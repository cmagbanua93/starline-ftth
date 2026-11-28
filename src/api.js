const express = require('express');
const { query, withTx, FIBER_COLORS } = require('./db');
const graph = require('./graph');
const backups = require('./backups');

/* ---- billing area codes, read from the monitor ----
 * The monitor already syncs the billing export, so it is the one place that
 * knows which area codes exist and how many subscribers sit on each. Unset
 * simply means the Area picker on the map falls back to free text. */
const MONITOR_URL = (process.env.MONITOR_URL || '').replace(/\/$/, '');
const MONITOR_TOKEN = process.env.MONITOR_TOKEN || '';

const router = express.Router();

const DEVICE_TYPES = ['OLT', 'NAP', 'SPLITTER', 'JOINT'];
const LABELING = ['number', 'color', 'both'];
const colorFor = (portNo) => FIBER_COLORS[(portNo - 1) % FIBER_COLORS.length];
const DEVICE_STATUS = ['active', 'planned', 'fault', 'offline'];
const PORT_STATUS = ['free', 'used', 'reserved', 'faulty'];
const LINK_STATUS = ['active', 'planned', 'cut'];
const SUB_STATUS = ['active', 'suspended', 'pending', 'disconnected'];

function bad(res, msg) {
  return res.status(400).json({ error: msg });
}

function asNum(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clean(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/* ------------------------------------------------------------------ */
/* whole-network snapshot                                              */
/* ------------------------------------------------------------------ */

async function loadNetwork() {
  const [devices, ports, links, subscribers] = await Promise.all([
    query('SELECT * FROM devices ORDER BY type, name').then((r) => r.rows),
    query('SELECT * FROM ports ORDER BY device_id, port_kind, port_no').then((r) => r.rows),
    query('SELECT * FROM links ORDER BY created_at').then((r) => r.rows),
    query('SELECT * FROM subscribers ORDER BY name').then((r) => r.rows),
  ]);
  return { devices, ports, links, subscribers };
}

router.get('/network', async (req, res, next) => {
  try {
    const net = await loadNetwork();
    const capacity = graph.capacityByDevice(net.devices, net.ports, net.links, net.subscribers);
    const reachable = [...graph.reachableFromOlts(net.devices, net.ports, net.links)];
    res.json({ ...net, capacity, reachable });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* devices                                                             */
/* ------------------------------------------------------------------ */

/**
 * Bring a device's ports in line with its configured counts.
 *
 * Devices have two kinds of port: `in` — the feeder coming from upstream — and
 * `out` — the distribution/drop ports. A 1:8 NAP is one `in` and eight `out`.
 * An OLT is all outputs (its PON ports) and has no feeder-in.
 *
 * Output ports are given their TIA-598-C pigtail colour by position, because
 * that is how they are identified in the field.
 */
/* FBT tap cassette: the pigtail numbers printed on the cassette (env-overridable). */
const FBT_IN_LABEL = process.env.FBT_IN_LABEL || '201';
const FBT_THRU_LABEL = process.env.FBT_THRU_LABEL || '202';
const THRU_PORT_NO = 100;              // kept clear of the numbered subscriber ports
const TAP_RATIO = 'FBT 15/85 + 1:8';

async function syncPorts(client, deviceId, outCount, inCount, deviceType) {
  const existing = await client.query(
    `SELECT id, port_no, port_kind, status FROM ports WHERE device_id = $1 AND role IS DISTINCT FROM 'thru'
     ORDER BY port_kind, port_no`,
    [deviceId]
  );

  const isJoint = deviceType === 'JOINT';
  const wanted = { in: inCount, out: outCount };
  for (const kind of ['in', 'out']) {
    const have = new Set(existing.rows.filter((r) => r.port_kind === kind).map((r) => r.port_no));
    for (let n = 1; n <= wanted[kind]; n++) {
      if (have.has(n)) continue;
      // In a closure both sides of a splice carry the core's colour: white in,
      // white out. Elsewhere only the output ports are colour-coded pigtails.
      const color = isJoint || kind === 'out' ? colorFor(n) : null;
      const label = !isJoint && kind === 'in'
        ? (wanted.in > 1 ? `Feeder in ${n}` : 'Feeder in')
        : null;
      await client.query(
        `INSERT INTO ports (device_id, port_no, port_kind, fiber_color, label)
         VALUES ($1, $2, $3, $4, $5)`,
        [deviceId, n, kind, color, label]
      );
    }

    // Trim extras, but never destroy a port carrying a link or a subscriber.
    const extras = existing.rows.filter((r) => r.port_kind === kind && r.port_no > wanted[kind]);
    for (const p of extras) {
      const linked = await client.query(
        'SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1 LIMIT 1',
        [p.id]
      );
      const sub = await client.query('SELECT 1 FROM subscribers WHERE port_id = $1 LIMIT 1', [p.id]);
      if (linked.rowCount === 0 && sub.rowCount === 0) {
        await client.query('DELETE FROM ports WHERE id = $1', [p.id]);
      }
    }
  }
  await syncTapPort(client, deviceId);
}

/* A tap box has one extra output, "to next box", and its feeder-in is labelled
   with the pigtail number printed on the cassette. Taking the tap off removes the
   extra output unless a cable is still plugged into it. */
async function syncTapPort(client, deviceId) {
  const d = await client.query('SELECT tap FROM devices WHERE id = $1', [deviceId]);
  const tap = !!(d.rowCount && d.rows[0].tap);
  const thru = await client.query(`SELECT id FROM ports WHERE device_id = $1 AND role = 'thru'`, [deviceId]);
  if (tap) {
    if (!thru.rowCount) {
      await client.query(
        `INSERT INTO ports (device_id, port_no, port_kind, label, role) VALUES ($1, $2, 'out', $3, 'thru')
         ON CONFLICT DO NOTHING`, [deviceId, THRU_PORT_NO, `To next box · ${FBT_THRU_LABEL}`]);
    }
    await client.query(
      `UPDATE ports SET label = $2 WHERE device_id = $1 AND port_kind = 'in' AND (label IS NULL OR label LIKE 'Feeder in%')`,
      [deviceId, `From previous box · ${FBT_IN_LABEL}`]);
  } else if (thru.rowCount) {
    const linked = await client.query('SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1 LIMIT 1', [thru.rows[0].id]);
    if (!linked.rowCount) await client.query('DELETE FROM ports WHERE id = $1', [thru.rows[0].id]);
    await client.query(`UPDATE ports SET label = 'Feeder in' WHERE device_id = $1 AND port_kind = 'in' AND label LIKE 'From previous box%'`, [deviceId]);
  }
}

router.post('/devices', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!DEVICE_TYPES.includes(b.type)) return bad(res, 'invalid device type');
    const lat = asNum(b.lat);
    const lng = asNum(b.lng);
    if (lat === null || lng === null) return bad(res, 'lat/lng required');
    const name = clean(b.name);
    if (!name) return bad(res, 'name required');
    const portCount = Math.max(0, Math.min(256, parseInt(b.port_count, 10) || 8));
    // A closure is a set of splices: every core has an in side and an out side,
    // so its two counts always match.
    const defaultIn = b.type === 'OLT' ? 0 : 1;
    const inputCount = b.type === 'JOINT'
      ? portCount
      : Math.max(0, Math.min(8, b.input_count === undefined ? defaultIn : parseInt(b.input_count, 10) || 0));
    const status = DEVICE_STATUS.includes(b.status) ? b.status : 'active';
    const labeling = LABELING.includes(b.port_labeling) ? b.port_labeling : 'number';

    const device = await withTx(async (client) => {
      const r = await client.query(
        `INSERT INTO devices (type, name, lat, lng, model, status, port_count, input_count,
                              port_labeling, splitter_ratio, area, address, notes, tap)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [
          b.type, name, lat, lng, clean(b.model), status, portCount, inputCount, labeling,
          b.tap && b.type === 'NAP' ? TAP_RATIO : clean(b.splitter_ratio), clean(b.area), clean(b.address), clean(b.notes),
          !!b.tap && b.type === 'NAP',
        ]
      );
      await syncPorts(client, r.rows[0].id, portCount, inputCount, b.type);
      return r.rows[0];
    });

    const ports = await query(
      'SELECT * FROM ports WHERE device_id = $1 ORDER BY port_kind, port_no',
      [device.id]
    );
    res.status(201).json({ device, ports: ports.rows });
  } catch (e) {
    next(e);
  }
});

router.patch('/devices/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const fields = [];
    const values = [];
    const set = (col, val) => {
      if (val === undefined) return;
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };

    if (b.type !== undefined) {
      if (!DEVICE_TYPES.includes(b.type)) return bad(res, 'invalid device type');
      set('type', b.type);
    }
    if (b.status !== undefined) {
      if (!DEVICE_STATUS.includes(b.status)) return bad(res, 'invalid status');
      set('status', b.status);
    }
    if (b.name !== undefined) {
      const n = clean(b.name);
      if (!n) return bad(res, 'name required');
      set('name', n);
    }
    if (b.lat !== undefined) set('lat', asNum(b.lat));
    if (b.lng !== undefined) set('lng', asNum(b.lng));
    for (const col of ['model', 'splitter_ratio', 'area', 'address', 'notes']) {
      if (b[col] !== undefined) set(col, clean(b[col]));
    }

    if (b.tap !== undefined) {
      set('tap', !!b.tap);
      if (b.tap && b.splitter_ratio === undefined) set('splitter_ratio', TAP_RATIO);
    }
    if (b.port_labeling !== undefined) {
      if (!LABELING.includes(b.port_labeling)) return bad(res, 'invalid port labeling');
      set('port_labeling', b.port_labeling);
    }

    let portCount;
    if (b.port_count !== undefined) {
      portCount = Math.max(0, Math.min(256, parseInt(b.port_count, 10) || 0));
      set('port_count', portCount);
    }
    let inputCount;
    if (b.input_count !== undefined) {
      inputCount = Math.max(0, Math.min(8, parseInt(b.input_count, 10) || 0));
      set('input_count', inputCount);
    }

    // Keep a closure's two sides matched: every core is in + out.
    const existing = await query('SELECT type, port_count, input_count FROM devices WHERE id = $1', [
      req.params.id,
    ]);
    if (!existing.rowCount) return res.status(404).json({ error: 'device not found' });
    const finalType = b.type !== undefined ? b.type : existing.rows[0].type;
    if (finalType === 'JOINT') {
      const cores = portCount !== undefined ? portCount : existing.rows[0].port_count;
      if (inputCount !== cores) { inputCount = cores; set('input_count', cores); }
    }

    if (!fields.length) return bad(res, 'nothing to update');
    set('updated_at', new Date());
    values.push(req.params.id);

    const result = await withTx(async (client) => {
      const r = await client.query(
        `UPDATE devices SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values
      );
      if (!r.rowCount) return null;
      if (portCount !== undefined || inputCount !== undefined || b.type !== undefined || b.tap !== undefined) {
        await syncPorts(
          client,
          req.params.id,
          portCount !== undefined ? portCount : r.rows[0].port_count,
          inputCount !== undefined ? inputCount : r.rows[0].input_count,
          r.rows[0].type
        );
      }
      return r.rows[0];
    });
    if (!result) return res.status(404).json({ error: 'device not found' });

    const ports = await query(
      'SELECT * FROM ports WHERE device_id = $1 ORDER BY port_kind, port_no',
      [req.params.id]
    );
    res.json({ device: result, ports: ports.rows });
  } catch (e) {
    next(e);
  }
});

router.delete('/devices/:id', async (req, res, next) => {
  try {
    const r = await query('DELETE FROM devices WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'device not found' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* ports                                                               */
/* ------------------------------------------------------------------ */

router.patch('/ports/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const fields = [];
    const values = [];
    const set = (col, val) => {
      if (val === undefined) return;
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };
    if (b.status !== undefined) {
      if (!PORT_STATUS.includes(b.status)) return bad(res, 'invalid port status');
      set('status', b.status);
    }
    if (b.label !== undefined) set('label', clean(b.label));
    if (b.notes !== undefined) set('notes', clean(b.notes));
    if (b.fiber_color !== undefined) set('fiber_color', clean(b.fiber_color));
    if (!fields.length) return bad(res, 'nothing to update');
    values.push(req.params.id);

    const r = await query(
      `UPDATE ports SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (!r.rowCount) return res.status(404).json({ error: 'port not found' });
    res.json(r.rows[0]);
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* links                                                               */
/* ------------------------------------------------------------------ */

router.post('/links', async (req, res, next) => {
  try {
    const b = req.body || {};
    const fromId = clean(b.from_port_id);
    const toId = clean(b.to_port_id);
    if (!fromId || !toId) return bad(res, 'from_port_id and to_port_id required');
    if (fromId === toId) return bad(res, 'cannot link a port to itself');

    const ports = await query('SELECT * FROM ports WHERE id = ANY($1::uuid[])', [[fromId, toId]]);
    if (ports.rowCount !== 2) return bad(res, 'one or both ports not found');
    const [pa, pb] = ports.rows;
    if (pa.device_id === pb.device_id) return bad(res, 'both ports are on the same device');
    // Feeder-in vs output is a labelling convenience, not a physical law — a
    // splice closure joins cores in whatever direction the plant runs. The UI
    // warns about an unusual pairing; the API does not refuse it.

    const busy = await query(
      `SELECT from_port_id, to_port_id FROM links
       WHERE from_port_id = ANY($1::uuid[]) OR to_port_id = ANY($1::uuid[])`,
      [[fromId, toId]]
    );
    if (busy.rowCount) return bad(res, 'a port is already connected to something else');

    const status = LINK_STATUS.includes(b.status) ? b.status : 'active';
    const link = await withTx(async (client) => {
      const r = await client.query(
        `INSERT INTO links (from_port_id, to_port_id, cable_length_m, fiber_core, cable_type, status, path, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          fromId, toId, asNum(b.cable_length_m), clean(b.fiber_core), clean(b.cable_type),
          status, b.path ? JSON.stringify(b.path) : null, clean(b.notes),
        ]
      );
      await client.query(
        `UPDATE ports SET status = 'used' WHERE id = ANY($1::uuid[]) AND status <> 'faulty'`,
        [[fromId, toId]]
      );
      return r.rows[0];
    });
    res.status(201).json(link);
  } catch (e) {
    next(e);
  }
});

/**
 * Re-point one end of an existing link onto a different port, keeping the
 * link's route, length and notes. Frees the port it was on.
 */
router.post('/links/:id/move', async (req, res, next) => {
  try {
    const { end, port_id: newPortId } = req.body || {};
    if (!['from', 'to'].includes(end)) return bad(res, "end must be 'from' or 'to'");
    if (!clean(newPortId)) return bad(res, 'port_id required');

    const cur = await query('SELECT * FROM links WHERE id = $1', [req.params.id]);
    if (!cur.rowCount) return res.status(404).json({ error: 'link not found' });
    const link = cur.rows[0];

    const oldPortId = end === 'from' ? link.from_port_id : link.to_port_id;
    const otherPortId = end === 'from' ? link.to_port_id : link.from_port_id;
    if (newPortId === oldPortId) return res.json(link);
    if (newPortId === otherPortId) return bad(res, 'both ends would be the same port');

    const ports = await query('SELECT * FROM ports WHERE id = ANY($1::uuid[])', [
      [newPortId, otherPortId],
    ]);
    if (ports.rowCount !== 2) return bad(res, 'port not found');
    const np = ports.rows.find((p) => p.id === newPortId);
    const op = ports.rows.find((p) => p.id === otherPortId);
    if (np.device_id === op.device_id) return bad(res, 'both ends would be on the same device');

    const busy = await query(
      'SELECT 1 FROM links WHERE (from_port_id = $1 OR to_port_id = $1) AND id <> $2',
      [newPortId, req.params.id]
    );
    if (busy.rowCount) return bad(res, 'that port already has a fiber link');
    const sub = await query('SELECT 1 FROM subscribers WHERE port_id = $1', [newPortId]);
    if (sub.rowCount) return bad(res, 'that port is taken by a subscriber');

    const updated = await withTx(async (client) => {
      const col = end === 'from' ? 'from_port_id' : 'to_port_id';
      const r = await client.query(
        `UPDATE links SET ${col} = $1 WHERE id = $2 RETURNING *`,
        [newPortId, req.params.id]
      );
      await client.query(
        `UPDATE ports SET status = 'used' WHERE id = $1 AND status <> 'faulty'`,
        [newPortId]
      );
      const stillUsed = await client.query('SELECT 1 FROM subscribers WHERE port_id = $1', [oldPortId]);
      if (!stillUsed.rowCount) {
        await client.query(`UPDATE ports SET status = 'free' WHERE id = $1 AND status = 'used'`, [oldPortId]);
      }
      return r.rows[0];
    });
    res.json(updated);
  } catch (e) {
    next(e);
  }
});

router.patch('/links/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const fields = [];
    const values = [];
    const set = (col, val) => {
      if (val === undefined) return;
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };
    if (b.status !== undefined) {
      if (!LINK_STATUS.includes(b.status)) return bad(res, 'invalid link status');
      set('status', b.status);
    }
    if (b.cable_length_m !== undefined) set('cable_length_m', asNum(b.cable_length_m));
    for (const col of ['fiber_core', 'cable_type', 'notes']) {
      if (b[col] !== undefined) set(col, clean(b[col]));
    }
    if (b.path !== undefined) set('path', b.path ? JSON.stringify(b.path) : null);
    if (!fields.length) return bad(res, 'nothing to update');
    values.push(req.params.id);

    const r = await query(
      `UPDATE links SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );
    if (!r.rowCount) return res.status(404).json({ error: 'link not found' });
    res.json(r.rows[0]);
  } catch (e) {
    next(e);
  }
});

router.delete('/links/:id', async (req, res, next) => {
  try {
    const result = await withTx(async (client) => {
      const r = await client.query('DELETE FROM links WHERE id = $1 RETURNING *', [req.params.id]);
      if (!r.rowCount) return null;
      const l = r.rows[0];
      for (const pid of [l.from_port_id, l.to_port_id]) {
        const sub = await client.query('SELECT 1 FROM subscribers WHERE port_id = $1 LIMIT 1', [pid]);
        if (sub.rowCount === 0) {
          await client.query(`UPDATE ports SET status = 'free' WHERE id = $1 AND status = 'used'`, [pid]);
        }
      }
      return l;
    });
    if (!result) return res.status(404).json({ error: 'link not found' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* subscribers                                                         */
/* ------------------------------------------------------------------ */

const SUB_TEXT_COLS = ['address', 'phone', 'pppoe_username', 'plan', 'onu_serial', 'notes'];

router.post('/subscribers', async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = clean(b.name);
    if (!name) return bad(res, 'name required');
    const portId = clean(b.port_id);
    const status = SUB_STATUS.includes(b.status) ? b.status : 'active';

    if (portId) {
      const taken = await query('SELECT 1 FROM subscribers WHERE port_id = $1', [portId]);
      if (taken.rowCount) return bad(res, 'that port already has a subscriber');
      const linked = await query(
        'SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1',
        [portId]
      );
      if (linked.rowCount) return bad(res, 'that port is used by a fiber link');
      const kind = await query('SELECT port_kind FROM ports WHERE id = $1', [portId]);
      if (kind.rows[0]?.port_kind === 'in') {
        return bad(res, 'a subscriber cannot sit on a feeder-in port');
      }
    }

    const sub = await withTx(async (client) => {
      const r = await client.query(
        `INSERT INTO subscribers (port_id, name, address, phone, pppoe_username, plan, onu_serial,
                                  status, lat, lng, drop_length_m, installed_on, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          portId, name, clean(b.address), clean(b.phone), clean(b.pppoe_username), clean(b.plan),
          clean(b.onu_serial), status, asNum(b.lat), asNum(b.lng), asNum(b.drop_length_m),
          clean(b.installed_on), clean(b.notes),
        ]
      );
      if (portId) {
        await client.query(`UPDATE ports SET status = 'used' WHERE id = $1 AND status <> 'faulty'`, [portId]);
      }
      return r.rows[0];
    });
    res.status(201).json(sub);
  } catch (e) {
    next(e);
  }
});

router.patch('/subscribers/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const current = await query('SELECT * FROM subscribers WHERE id = $1', [req.params.id]);
    if (!current.rowCount) return res.status(404).json({ error: 'subscriber not found' });
    const prevPort = current.rows[0].port_id;

    const fields = [];
    const values = [];
    const set = (col, val) => {
      if (val === undefined) return;
      values.push(val);
      fields.push(`${col} = $${values.length}`);
    };

    if (b.name !== undefined) {
      const n = clean(b.name);
      if (!n) return bad(res, 'name required');
      set('name', n);
    }
    if (b.status !== undefined) {
      if (!SUB_STATUS.includes(b.status)) return bad(res, 'invalid subscriber status');
      set('status', b.status);
    }
    for (const col of SUB_TEXT_COLS) if (b[col] !== undefined) set(col, clean(b[col]));
    if (b.lat !== undefined) set('lat', asNum(b.lat));
    if (b.lng !== undefined) set('lng', asNum(b.lng));
    if (b.drop_length_m !== undefined) set('drop_length_m', asNum(b.drop_length_m));
    if (b.installed_on !== undefined) set('installed_on', clean(b.installed_on));

    let newPort;
    if (b.port_id !== undefined) {
      newPort = clean(b.port_id);
      if (newPort && newPort !== prevPort) {
        const taken = await query('SELECT 1 FROM subscribers WHERE port_id = $1', [newPort]);
        if (taken.rowCount) return bad(res, 'that port already has a subscriber');
        const linked = await query(
          'SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1',
          [newPort]
        );
        if (linked.rowCount) return bad(res, 'that port is used by a fiber link');
      }
      set('port_id', newPort);
    }

    if (!fields.length) return bad(res, 'nothing to update');
    set('updated_at', new Date());
    values.push(req.params.id);

    const sub = await withTx(async (client) => {
      const r = await client.query(
        `UPDATE subscribers SET ${fields.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values
      );
      if (newPort !== undefined && prevPort && prevPort !== newPort) {
        await client.query(`UPDATE ports SET status = 'free' WHERE id = $1 AND status = 'used'`, [prevPort]);
      }
      if (newPort) {
        await client.query(`UPDATE ports SET status = 'used' WHERE id = $1 AND status <> 'faulty'`, [newPort]);
      }
      return r.rows[0];
    });
    res.json(sub);
  } catch (e) {
    next(e);
  }
});

router.delete('/subscribers/:id', async (req, res, next) => {
  try {
    const result = await withTx(async (client) => {
      const r = await client.query('DELETE FROM subscribers WHERE id = $1 RETURNING *', [req.params.id]);
      if (!r.rowCount) return null;
      const pid = r.rows[0].port_id;
      if (pid) {
        await client.query(`UPDATE ports SET status = 'free' WHERE id = $1 AND status = 'used'`, [pid]);
      }
      return r.rows[0];
    });
    if (!result) return res.status(404).json({ error: 'subscriber not found' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* tracing                                                             */
/* ------------------------------------------------------------------ */

router.get('/impact', async (req, res, next) => {
  try {
    const { linkId, deviceId } = req.query;
    if (!linkId && !deviceId) return bad(res, 'linkId or deviceId required');
    const net = await loadNetwork();
    const result = graph.impactOf({ linkId, deviceId }, net.devices, net.ports, net.links, net.subscribers);
    const deviceById = new Map(net.devices.map((d) => [d.id, d]));
    const portById = new Map(net.ports.map((p) => [p.id, p]));
    res.json({
      ...result,
      lostDevices: result.lostDeviceIds.map((id) => deviceById.get(id)).filter(Boolean),
      affectedSubscribers: result.affectedSubscribers.map((s) => {
        const port = portById.get(s.port_id);
        const dev = port ? deviceById.get(port.device_id) : null;
        return { ...s, port_no: port?.port_no ?? null, device_name: dev?.name ?? null };
      }),
    });
  } catch (e) {
    next(e);
  }
});

router.get('/trace/:deviceId', async (req, res, next) => {
  try {
    const net = await loadNetwork();
    const path = graph.pathToOlt(req.params.deviceId, net.devices, net.ports, net.links);
    if (!path) return res.json({ connected: false, hops: [] });
    const deviceById = new Map(net.devices.map((d) => [d.id, d]));
    const portById = new Map(net.ports.map((p) => [p.id, p]));
    res.json({
      connected: true,
      oltId: path.oltId,
      hops: path.hops.map((h) => ({
        ...h,
        device: deviceById.get(h.deviceId),
        viaPort: portById.get(h.viaPortId),
        peerPort: portById.get(h.peerPortId),
      })),
    });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* import / export                                                     */
/* ------------------------------------------------------------------ */

router.get('/export', async (req, res, next) => {
  try {
    const net = await loadNetwork();
    res.setHeader('Content-Disposition', 'attachment; filename="ftth-network.json"');
    res.json({ exportedAt: new Date().toISOString(), ...net });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* ticketing backups stored here (see src/backups.js)                  */
/* ------------------------------------------------------------------ */

router.get('/backups', async (req, res, next) => {
  try {
    res.json({ backups: await backups.list(req.query.limit) });
  } catch (e) {
    next(e);
  }
});

/* Download one stored copy as the db.json it came from, ready to drop back
   onto the ticketing volume. */
router.get('/backups/:id', async (req, res, next) => {
  try {
    const row = await backups.fetchOne(req.params.id);
    if (!row) return res.status(404).json({ error: 'backup not found' });
    const stamp = new Date(row.taken_at).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="db-${stamp}.json"`);
    res.send(row.payload);
  } catch (e) {
    next(e);
  }
});

/* Run a backup immediately instead of waiting for the daily timer. */
router.post('/backups/run', async (req, res, next) => {
  try {
    const result = await backups.runOnce();
    if (!result) return res.status(502).json({ error: 'backup failed — see server logs' });
    res.json({ ok: true, ...result });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* installations driven from the ticketing system                      */
/* ------------------------------------------------------------------ */

function metresBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Boxes a technician could drop a new subscriber onto, with every output port
 * and its true state. "Free" means free in fact, not merely flagged free: a port
 * carrying a fiber link or already holding a subscriber is occupied whatever its
 * status column says.
 */
router.get('/nap-candidates', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const lat = asNum(req.query.lat);
    const lng = asNum(req.query.lng);

    const [devices, ports, links, subs] = await Promise.all([
      query(`SELECT id, name, type, area, lat, lng, status, port_labeling, tap, splitter_ratio
             FROM devices WHERE type IN ('NAP','SPLITTER') ORDER BY name`).then((r) => r.rows),
      query(`SELECT id, device_id, port_no, label, status, fiber_color, reserved_for, role
             FROM ports WHERE port_kind = 'out' ORDER BY device_id, port_no`).then((r) => r.rows),
      query('SELECT from_port_id, to_port_id FROM links').then((r) => r.rows),
      query('SELECT port_id FROM subscribers WHERE port_id IS NOT NULL').then((r) => r.rows),
    ]);

    const taken = new Set();
    for (const l of links) { taken.add(l.from_port_id); taken.add(l.to_port_id); }
    for (const s of subs) taken.add(s.port_id);

    const byDevice = new Map();
    const thruOf = new Map();          // tap boxes: the "to next box" output, kept out of the subscriber ports
    for (const p of ports) {
      let state = 'free';
      if (taken.has(p.id) || p.status === 'used') state = 'occupied';
      else if (p.status === 'faulty') state = 'faulty';
      else if (p.status === 'reserved') state = 'reserved';
      if (p.role === 'thru') {
        thruOf.set(p.device_id, { id: p.id, label: p.label, state, pigtail: FBT_THRU_LABEL });
        continue;
      }
      if (!byDevice.has(p.device_id)) byDevice.set(p.device_id, []);
      byDevice.get(p.device_id).push({
        id: p.id, port_no: p.port_no, label: p.label,
        fiber_color: p.fiber_color, state, reserved_for: p.reserved_for,
      });
    }

    let naps = devices.map((d) => {
      const ps = byDevice.get(d.id) || [];
      const count = (s) => ps.filter((p) => p.state === s).length;
      return {
        id: d.id, name: d.name, type: d.type, area: d.area,
        lat: d.lat, lng: d.lng, status: d.status, port_labeling: d.port_labeling,
        tap: !!d.tap, splitter_ratio: d.splitter_ratio, thru: thruOf.get(d.id) || null,
        ports: ps,
        counts: { total: ps.length, free: count('free'), reserved: count('reserved'),
                  occupied: count('occupied'), faulty: count('faulty') },
        distance_m: (lat != null && lng != null && d.lat != null && d.lng != null)
          ? Math.round(metresBetween(lat, lng, d.lat, d.lng)) : null,
      };
    });

    if (q) {
      naps = naps.filter((d) =>
        String(d.name || '').toLowerCase().includes(q) ||
        String(d.area || '').toLowerCase().includes(q));
    }
    // Nearest first when we know where the technician is; otherwise the boxes
    // with the most room, so a full NAP never tops the list.
    naps.sort((a, b) => {
      if (a.distance_m != null && b.distance_m != null) return a.distance_m - b.distance_m;
      if (a.counts.free !== b.counts.free) return b.counts.free - a.counts.free;
      return String(a.name).localeCompare(String(b.name));
    });

    res.json({ naps });
  } catch (e) {
    next(e);
  }
});

/* Shared checks: is this port genuinely available to `ticketId`? */
async function portBlocker(client, port, ticketId, opts = {}) {
  if (port.port_kind === 'in') return { code: 400, error: 'a subscriber cannot sit on a feeder-in port' };
  if (port.role === 'thru' && !opts.feeder) return { code: 400, error: 'that is the "to next box" pass-through of a tap cassette, not a subscriber port' };
  const linked = await client.query('SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1', [port.id]);
  if (linked.rowCount) return { code: 409, error: 'that port carries a fiber link' };
  const held = await client.query('SELECT 1 FROM subscribers WHERE port_id = $1', [port.id]);
  if (held.rowCount) return { code: 409, error: 'that port already has a subscriber' };
  if (port.status === 'faulty') return { code: 409, error: 'that port is marked faulty' };
  if (port.status === 'used') return { code: 409, error: 'that port is already in use' };
  if (port.status === 'reserved' && port.reserved_for && port.reserved_for !== ticketId) {
    return { code: 409, error: 'that port is already held for another job' };
  }
  return null;
}

/* Hold a port for a job on its way, so two technicians cannot claim it. */
router.post('/ports/:id/reserve', async (req, res, next) => {
  try {
    const ticketId = clean((req.body || {}).ticketId);
    if (!ticketId) return bad(res, 'ticketId required');
    /* a NAP job holding a "to next box" output to feed its new box (a house never may) */
    const feeder = (req.body || {}).purpose === 'feeder';

    const out = await withTx(async (client) => {
      const r = await client.query('SELECT * FROM ports WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!r.rowCount) return { code: 404, error: 'port not found' };
      const port = r.rows[0];
      const blocked = await portBlocker(client, port, ticketId, { feeder });
      if (blocked) return blocked;
      const u = await client.query(
        `UPDATE ports SET status = 'reserved', reserved_for = $2, reserved_at = now()
         WHERE id = $1 RETURNING *`, [port.id, ticketId]);
      const d = await client.query('SELECT name, area FROM devices WHERE id = $1', [port.device_id]);
      return { port: u.rows[0], device: d.rows[0] || null };
    });

    if (out.error) return res.status(out.code).json({ error: out.error });
    res.json(out);
  } catch (e) {
    next(e);
  }
});

/* Let a held port go — the job was cancelled, or the technician chose another. */
router.post('/ports/:id/release', async (req, res, next) => {
  try {
    const ticketId = clean((req.body || {}).ticketId);
    const r = await query(
      `UPDATE ports SET status = 'free', reserved_for = NULL, reserved_at = NULL
       WHERE id = $1 AND status = 'reserved'
         AND ($2::text IS NULL OR reserved_for IS NULL OR reserved_for = $2)
       RETURNING *`, [req.params.id, ticketId]);
    if (!r.rowCount) return res.status(409).json({ error: 'that port is not held for this job' });
    res.json({ port: r.rows[0] });
  } catch (e) {
    next(e);
  }
});

/**
 * A completed installation: put the subscriber on the port and mark it used, in
 * one transaction. Idempotent by ticket id, so the ticketing system can retry a
 * failed call for as long as it takes without risking a duplicate.
 */
/* ---- a NAP box installed in the field ----
 *
 * The technician's job already records everything the map needs: where the box
 * is, how big it is, which existing box feeds it and from which port. This
 * turns that into a real device with real ports, connected to the network,
 * so the next subscriber install can pick a port on it and an outage trace
 * knows what sits behind it.
 *
 * Idempotent on the ticket. Reopening and re-completing a job must never plant
 * a second box on the same post, so the first thing this does is look for the
 * box that job already created.
 */
/* Distance in metres between two GPS points. */
function metresBetween(aLat, aLng, bLat, bLng) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

/* ---- Sub-main boxes: a 4-port cassette with a second (usually 8-port) cassette
 * whose input pigtail plugs into port 1 of the 4-port, inside the same box.
 * The second cassette is its own device (so subscribers get its ports), placed at
 * the same pole and filed under the same billing area. Ports 2-4 of the 4-port stay
 * free to feed the next NAP boxes. */
async function addCompanionCassette(client, main, secondaryPorts, ticketId) {
  const compTicket = ticketId + ':cassette2';
  const already = await client.query('SELECT * FROM devices WHERE installed_by_ticket = $1', [compTicket]);
  if (already.rowCount) return { device: already.rows[0], link: null };
  /* Naming convention: a box fed from port N of another box is "<feeding box>-NAP<N>",
     so the cassette on port 1 of TUNGKIL-LCP1-SUB1 is TUNGKIL-LCP1-SUB1-NAP1.
     It is its own billing area (subscribers on it are filed under that name). */
  const compName = `${main.name}-NAP1`;
  const notes = `${secondaryPorts}-port cassette inside ${main.name}, fed from its port 1`;
  const lat = main.lat, lng = main.lng + 0.000012;   // ~1 m east so the two pins don't sit exactly on top of each other
  const same = await client.query(`SELECT * FROM devices WHERE upper(name) = upper($1) LIMIT 1`, [compName]);
  let r;
  if (same.rowCount && same.rows[0].status === 'planned') {
    /* The office already planned it as its own pin: finish that one instead of planting a second. */
    r = await client.query(
      `UPDATE devices SET lat = $2, lng = $3, status = 'active', port_count = $4, input_count = 1, splitter_ratio = $5,
         area = $6, address = COALESCE(address, $7), notes = concat_ws(' · ', NULLIF(notes, ''), $8::text),
         installed_by_ticket = $9, updated_at = now() WHERE id = $1 RETURNING *`,
      [same.rows[0].id, lat, lng, secondaryPorts, '1:' + secondaryPorts, compName, main.address, notes, compTicket]
    );
  } else {
    const name = same.rowCount ? `${compName} (${main.name} cassette 2)` : compName;   // never two boxes with one name
    r = await client.query(
      `INSERT INTO devices (type, name, lat, lng, status, port_count, input_count, port_labeling, splitter_ratio,
                            area, address, notes, installed_by_ticket)
       VALUES ('NAP',$1,$2,$3,'active',$4,1,'number',$5,$6,$7,$8,$9) RETURNING *`,
      [name, lat, lng, secondaryPorts, '1:' + secondaryPorts, name, main.address, notes, compTicket]
    );
  }
  const comp = r.rows[0];
  await syncPorts(client, comp.id, secondaryPorts, 1, 'NAP');
  const p1 = await client.query(`SELECT id FROM ports WHERE device_id = $1 AND port_kind = 'out' AND port_no = 1`, [main.id]);
  const cin = await client.query(`SELECT id FROM ports WHERE device_id = $1 AND port_kind = 'in' ORDER BY port_no LIMIT 1`, [comp.id]);
  let link = null;
  if (p1.rowCount && cin.rowCount) {
    const busy = await client.query('SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1', [p1.rows[0].id]);
    if (!busy.rowCount) {
      const lr = await client.query(
        `INSERT INTO links (from_port_id, to_port_id, cable_length_m, cable_type, status, notes)
         VALUES ($1,$2,0,'pigtail','active',$3) RETURNING *`,
        [p1.rows[0].id, cin.rows[0].id, 'Inside the box: second cassette on port 1']
      );
      link = lr.rows[0];
      await client.query(`UPDATE ports SET status = 'used' WHERE id = ANY($1::uuid[])`, [[p1.rows[0].id, cin.rows[0].id]]);
    }
  }
  return { device: comp, link };
}

/* ---- box naming (billing's Areas page renames boxes and their subscribers in one go) ----
 * AREA-LCPk / AREA-LCPk-SUBp / AREA-LCPk-SUBp-NAPn / AREA-LCPk-NAPn — the SUB and NAP
 * numbers are the port of the box it is fed from, so the name can be suggested from the map. */
const NAP_NAME_RE = /^[A-Z0-9]+-LCP\d{1,2}(-SUB\d{1,2}(-NAP\d{1,2})?|-NAP\d{1,2})?$/;
/* The name a box should have from what feeds it.
   - from port p of an LCP: a 4-port box -> LCP-SUBp; a tap cassette (start of a chain) -> LCP-SUBp-NAP1; else LCP-NAPp
   - from port n of a sub-main -> SUB-NAPn
   - from the "to next box" output of ...-SUBp-NAPn (a tap chain) -> ...-SUBp-NAP(n+1) */
function suggestNapName(feederName, feederPort, feederRole, box) {
  const fn = String(feederName || '').toUpperCase();
  if (feederRole === 'thru') {
    const m = /^(.*-SUB\d+-NAP)(\d+)$/.exec(fn);
    return m ? m[1] + (parseInt(m[2], 10) + 1) : '';
  }
  if (/-LCP\d+$/.test(fn)) return box && box.tap ? `${fn}-SUB${feederPort}-NAP1` : fn + (Number(box && box.ports) === 4 ? '-SUB' : '-NAP') + feederPort;
  if (/-SUB\d+$/.test(fn)) return fn + '-NAP' + feederPort;
  return '';
}
router.get('/naming', async (req, res, next) => {
  try {
    const r = await query(
      `SELECT d.id, d.name, d.area, d.status, d.port_count, d.tap,
              f.name AS feeder_name, fp.port_no AS feeder_port, fp.role AS feeder_role
         FROM devices d
         LEFT JOIN LATERAL (
           SELECT l.from_port_id FROM ports ip JOIN links l ON l.to_port_id = ip.id
            WHERE ip.device_id = d.id AND ip.port_kind = 'in' ORDER BY ip.port_no LIMIT 1) li ON true
         LEFT JOIN ports fp ON fp.id = li.from_port_id
         LEFT JOIN devices f ON f.id = fp.device_id
        WHERE d.type = 'NAP'
        ORDER BY d.name`);
    const boxes = r.rows.map((b) => {
      let suggested = '';
      const fn = String(b.feeder_name || '').toUpperCase();
      if (b.feeder_port && NAP_NAME_RE.test(fn)) suggested = suggestNapName(fn, b.feeder_port, b.feeder_role, { ports: b.port_count, tap: b.tap });
      return { id: b.id, name: b.name, area: b.area, status: b.status, port_count: b.port_count,
        feeder: b.feeder_name ? { name: b.feeder_name, port_no: b.feeder_port } : null, suggested };
    });
    res.json({ boxes });
  } catch (e) { next(e); }
});
router.post('/naming/rename', async (req, res, next) => {
  try {
    const from = clean((req.body || {}).from), to = clean((req.body || {}).to);
    if (!from || !to) return bad(res, 'from and to required');
    const r = await query(
      `UPDATE devices
          SET name = CASE WHEN lower(name) = lower($1) THEN $2 ELSE name END,
              area = CASE WHEN lower(coalesce(area, '')) = lower($1) OR lower(name) = lower($1) THEN $2 ELSE area END,
              updated_at = now()
        WHERE type = 'NAP' AND (lower(name) = lower($1) OR lower(coalesce(area, '')) = lower($1))
        RETURNING id, name`, [from, to]);
    res.json({ renamed: r.rowCount, devices: r.rows });
  } catch (e) { next(e); }
});

/* ---- planned boxes, for the technician's map in the ticketing app ----
 * The office names and pins a box as "planned" on this map; the technician picks
 * it on site instead of inventing a name. Existing boxes come along so the
 * technician can see the neighbourhood. */
router.get('/planned-naps', async (req, res, next) => {
  try {
    const planned = await query(
      `SELECT id, name, lat, lng, area, address, notes, port_count, tap FROM devices
       WHERE type = 'NAP' AND status = 'planned' AND installed_by_ticket IS NULL ORDER BY name`
    );
    const existing = await query(
      `SELECT id, type, name, lat, lng, status FROM devices
       WHERE NOT (type = 'NAP' AND status = 'planned' AND installed_by_ticket IS NULL) ORDER BY name`
    );
    res.json({ planned: planned.rows, existing: existing.rows });
  } catch (e) {
    next(e);
  }
});

router.post('/nap-installs', async (req, res, next) => {
  try {
    const b = req.body || {};
    const ticketId = clean(b.ticketId);
    if (!ticketId) return bad(res, 'ticketId required');
    const nap = b.nap || {};
    const name = clean(nap.name);
    if (!name) return bad(res, 'the new box needs a name');
    const lat = asNum(nap.lat);
    const lng = asNum(nap.lng);
    if (lat === null || lng === null) return bad(res, 'the new box needs GPS coordinates');

    /* Already done? Return what is there rather than doing it twice. */
    const existing = await query('SELECT * FROM devices WHERE installed_by_ticket = $1', [ticketId]);
    if (existing.rowCount) {
      const dev = existing.rows[0];
      const ports = await query(
        'SELECT * FROM ports WHERE device_id = $1 ORDER BY port_kind, port_no', [dev.id]
      );
      const link = await query(
        `SELECT l.* FROM links l JOIN ports p ON p.id = l.to_port_id
         WHERE p.device_id = $1 AND p.port_kind = 'in' LIMIT 1`, [dev.id]
      );
      return res.status(200).json({
        created: false, device: dev, ports: ports.rows, link: link.rows[0] || null,
        note: 'this job already placed its box on the map',
      });
    }

    /* 4, 8, 12 or 16 — whatever the technician chose. Anything else is a typo
       rather than a box, so it is rejected instead of creating a wrong device.

       Zero is the exception, and it means "size not recorded". Jobs finished
       before the box-size field existed still know where the box is and what it
       is called, and a box on the map at the right pole is worth far more than
       no box at all. It is deliberately created with no output ports rather
       than a guessed eight: invented ports would be offered to technicians by
       the subscriber port picker, and someone would hang a customer off a port
       that does not exist. With none, the box simply reads as having no
       capacity until its real size is set here. */
    const portCount = nap.port_count === undefined || nap.port_count === null || nap.port_count === ''
      ? 0
      : parseInt(nap.port_count, 10);
    if (![0, 4, 8, 12, 16].includes(portCount)) {
      return bad(res, 'box size must be 4, 8, 12 or 16 ports');
    }
    const status = DEVICE_STATUS.includes(nap.status) ? nap.status : 'active';
    /* FBT tap cassette: always 8 subscriber ports plus "to next box" */
    const tap = !!nap.tap;
    if (tap && portCount && portCount !== 8) return bad(res, 'an FBT tap cassette has 8 subscriber ports');
    const enclosure = parseInt(nap.enclosure_ports, 10);
    const modelText = clean(nap.model) || (([8, 16].includes(enclosure) ? `${enclosure}-port NAP box` : '') + (tap ? ' · FBT 15/85 + 1:8 cassette' : '')).replace(/^ · /, '') || null;
    const combo = b.combo || nap.combo || null;
    const secondaryPorts = combo ? parseInt(combo.secondary_ports, 10) : 0;
    if (combo && ![4, 8, 12, 16].includes(secondaryPorts)) return bad(res, 'the second cassette must be 4, 8, 12 or 16 ports');
    if (combo && portCount !== 0 && portCount < 2) return bad(res, 'a sub-main box needs at least 2 ports on its first cassette');

    const feeder = b.feeder || {};
    const fromPortId = clean(feeder.from_port_id);
    if (fromPortId) {
      /* Check the parent port before creating anything, so a taken port does not
         leave a stranded box behind. */
      const fp = await query('SELECT * FROM ports WHERE id = $1', [fromPortId]);
      if (!fp.rowCount) return bad(res, 'the port on the feeding box was not found');
      const busy = await query(
        'SELECT 1 FROM links WHERE from_port_id = $1 OR to_port_id = $1', [fromPortId]
      );
      if (busy.rowCount) return bad(res, 'that port on the feeding box is already connected to something else');
    }

    /* ---- the box was planned on the map: finish THAT box, don't create another ----
       Its name is the office's, not whatever was typed in the field. Its pin moves
       to the technician's GPS, because the post that was actually used is the truth. */
    const plannedId = clean(b.plannedId);
    if (plannedId) {
      const out = await withTx(async (client) => {
        const pr = await client.query('SELECT * FROM devices WHERE id = $1 FOR UPDATE', [plannedId]);
        if (!pr.rowCount) { const e = new Error('the planned box was not found on the map — it may have been deleted'); e.status = 400; throw e; }
        const pd = pr.rows[0];
        if (pd.type !== 'NAP') { const e = new Error('the chosen item on the map is not a NAP box'); e.status = 400; throw e; }
        if (pd.installed_by_ticket && pd.installed_by_ticket !== ticketId) {
          const e = new Error(`${pd.name} was already installed by another job`); e.status = 400; throw e;
        }
        if (pd.status !== 'planned' && !pd.installed_by_ticket) {
          const e = new Error(`${pd.name} is not a planned box (status: ${pd.status})`); e.status = 400; throw e;
        }
        const moved = metresBetween(pd.lat, pd.lng, lat, lng);
        const note = [pd.notes, nap.notes, `Planned at ${pd.lat.toFixed(6)},${pd.lng.toFixed(6)} — moved ${moved} m to the actual post`]
          .filter(Boolean).join(' · ');
        const r = await client.query(
          `UPDATE devices SET lat = $2, lng = $3, status = $4, model = COALESCE($5, model),
             port_count = CASE WHEN $6::int > 0 THEN $6::int ELSE port_count END,
             splitter_ratio = CASE WHEN $10::boolean THEN $11 WHEN $6::int > 0 THEN '1:' || $6::int ELSE splitter_ratio END,
             tap = $10::boolean,
             area = COALESCE(NULLIF(area, ''), name), address = COALESCE($7, address), notes = $8,
             installed_by_ticket = $1, updated_at = now()
           WHERE id = $9 RETURNING *`,
          [ticketId, lat, lng, status, modelText, portCount, clean(nap.address), note, plannedId, tap, TAP_RATIO]
        );
        const device = r.rows[0];
        await syncPorts(client, device.id, device.port_count, 1, 'NAP');
        let link = null;
        if (fromPortId) {
          const feedIn = await client.query(
            `SELECT id FROM ports WHERE device_id = $1 AND port_kind = 'in' ORDER BY port_no LIMIT 1`, [device.id]
          );
          const taken = feedIn.rowCount
            ? await client.query('SELECT 1 FROM links WHERE to_port_id = $1', [feedIn.rows[0].id]) : { rowCount: 1 };
          if (feedIn.rowCount && !taken.rowCount) {
            const lr = await client.query(
              `INSERT INTO links (from_port_id, to_port_id, cable_length_m, fiber_core, cable_type, status, notes)
               VALUES ($1,$2,$3,$4,$5,'active',$6) RETURNING *`,
              [fromPortId, feedIn.rows[0].id, asNum(feeder.cable_length_m), clean(feeder.fiber_color),
               clean(feeder.cable_type), 'Run recorded on the NAP installation job']
            );
            link = lr.rows[0];
            await client.query(`UPDATE ports SET status = 'used' WHERE id = ANY($1::uuid[])`, [[fromPortId, feedIn.rows[0].id]]);
          }
        }
        const companion = secondaryPorts ? await addCompanionCassette(client, device, secondaryPorts, ticketId) : null;
        return { device, link, moved, companion };
      }).catch((e) => { if (e.status === 400) { res.status(400).json({ error: e.message }); return null; } throw e; });
      if (!out) return;
      const ports = await query('SELECT * FROM ports WHERE device_id = $1 ORDER BY port_kind, port_no', [out.device.id]);
      return res.status(200).json({ created: false, planned: true, movedMeters: out.moved, device: out.device, ports: ports.rows, link: out.link,
        companion: out.companion ? out.companion.device : null });
    }

    const out = await withTx(async (client) => {
      const r = await client.query(
        `INSERT INTO devices (type, name, lat, lng, model, status, port_count, input_count,
                              port_labeling, splitter_ratio, area, address, notes, installed_by_ticket, tap)
         VALUES ('NAP',$1,$2,$3,$4,$5,$6,1,'number',$7,$8,$9,$10,$11,$12) RETURNING *`,
        [
          name, lat, lng, modelText, status, portCount,
          tap ? TAP_RATIO : portCount ? '1:' + portCount : '',   // a 4-port cassette is a 1:4; blank when unknown
          clean(nap.area) || name,     // the box name and the billing area are one value
          clean(nap.address), clean(nap.notes), ticketId, tap,
        ]
      );
      const device = r.rows[0];
      await syncPorts(client, device.id, portCount, 1, 'NAP');

      let link = null;
      if (fromPortId) {
        const feedIn = await client.query(
          `SELECT id FROM ports WHERE device_id = $1 AND port_kind = 'in' ORDER BY port_no LIMIT 1`,
          [device.id]
        );
        if (feedIn.rowCount) {
          const lr = await client.query(
            `INSERT INTO links (from_port_id, to_port_id, cable_length_m, fiber_core, cable_type, status, notes)
             VALUES ($1,$2,$3,$4,$5,'active',$6) RETURNING *`,
            [
              fromPortId, feedIn.rows[0].id,
              asNum(feeder.cable_length_m), clean(feeder.fiber_color),
              clean(feeder.cable_type), 'Run recorded on the NAP installation job',
            ]
          );
          link = lr.rows[0];
          await client.query(`UPDATE ports SET status = 'used' WHERE id = ANY($1::uuid[])`,
            [[fromPortId, feedIn.rows[0].id]]);
        }
      }
      const companion = secondaryPorts ? await addCompanionCassette(client, device, secondaryPorts, ticketId) : null;
      return { device, link, companion };
    });

    const ports = await query(
      'SELECT * FROM ports WHERE device_id = $1 ORDER BY port_kind, port_no', [out.device.id]
    );
    res.status(201).json({ created: true, device: out.device, ports: ports.rows, link: out.link,
      companion: out.companion ? out.companion.device : null });
  } catch (e) {
    next(e);
  }
});

router.post('/installations', async (req, res, next) => {
  const b = req.body || {};
  const ticketId = clean(b.ticketId);
  const portId = clean(b.portId);
  const s = b.subscriber || {};
  if (!ticketId) return bad(res, 'ticketId required');
  if (!portId) return bad(res, 'portId required');
  if (!clean(s.name)) return bad(res, 'subscriber name required');

  try {
    const out = await withTx(async (client) => {
      const seen = await client.query('SELECT * FROM subscribers WHERE installed_by_ticket = $1', [ticketId]);
      if (seen.rowCount) return { already: true, subscriber: seen.rows[0] };

      const pr = await client.query('SELECT * FROM ports WHERE id = $1 FOR UPDATE', [portId]);
      if (!pr.rowCount) return { code: 404, error: 'port not found' };
      const port = pr.rows[0];
      const blocked = await portBlocker(client, port, ticketId);
      if (blocked) return blocked;

      /* A re-used modem (its former subscriber stopped paying and billing has already
         given the account to the new one): the old pin gives the PPPoE up instead of
         blocking the new installation. Only when the ticket says so — otherwise a
         duplicate is still refused, because it is usually a typo. */
      let freed = null;
      const u = clean(s.pppoe_username);
      if (u && b.releasePppoe) {
        const holders = (await client.query(
          'SELECT * FROM subscribers WHERE lower(pppoe_username) = lower($1) AND coalesce(installed_by_ticket, \'\') <> $2 FOR UPDATE', [u, ticketId])).rows;
        for (const h of holders) {
          const st = h.status === 'active' ? 'disconnected' : h.status;
          const note = `PPPoE ${u} (modem) moved to ${clean(s.name)} — re-used modem, job ${ticketId} ${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)}`;
          const r = await client.query(
            'UPDATE subscribers SET pppoe_username = NULL, status = $2, notes = $3, updated_at = now() WHERE id = $1 RETURNING id, name, status',
            [h.id, st, (h.notes ? h.notes + '\n' : '') + note]);
          freed = r.rows[0];
        }
      }

      const ins = await client.query(
        `INSERT INTO subscribers
           (port_id, name, address, phone, pppoe_username, plan, onu_serial, status,
            lat, lng, drop_length_m, installed_on, notes, installed_by_ticket, account_no)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [portId, clean(s.name), clean(s.address), clean(s.phone), clean(s.pppoe_username),
         clean(s.plan), clean(s.onu_serial), asNum(s.lat), asNum(s.lng), asNum(s.drop_length_m),
         clean(s.installed_on), clean(s.notes), ticketId, clean(s.account_no)]
      );
      await client.query(
        `UPDATE ports SET status = 'used', reserved_for = NULL, reserved_at = NULL WHERE id = $1`,
        [portId]);
      return { subscriber: ins.rows[0], freed };
    });

    if (out.error) return res.status(out.code).json({ error: out.error });
    res.status(out.already ? 200 : 201).json(out);
  } catch (e) {
    // Losing a race, or a PPPoE username already on the map, should read as a
    // plain conflict rather than a 500.
    if (e && e.code === '23505') {
      const again = await query('SELECT * FROM subscribers WHERE installed_by_ticket = $1', [ticketId]);
      if (again.rowCount) return res.json({ already: true, subscriber: again.rows[0] });
      const u = clean(s.pppoe_username);
      const who = u ? await query(
        `SELECT s.name, s.status, d.name AS box, p.port_no FROM subscribers s
           LEFT JOIN ports p ON p.id = s.port_id LEFT JOIN devices d ON d.id = p.device_id
          WHERE lower(s.pppoe_username) = lower($1)`, [u]).catch(() => ({ rows: [] })) : { rows: [] };
      const h = who.rows[0];
      return res.status(409).json({ error: h
        ? `that PPPoE username (${u}) is already on the map — on ${h.name}'s pin` +
          (h.box ? ` at ${h.box} port ${h.port_no}` : '') + ` (${h.status}). Change or clear the PPPoE on that pin`
        : 'that PPPoE username is already on the map' });
    }
    next(e);
  }
});

/* Modem replaced on a repair: the subscriber now runs on the PPPoE account that
   is programmed in the replacement modem. Called by the monitor after billing has
   made the same change (ticketing → monitor /api/billing-modem-swap → here).
     body: { from: 'sl167', to: 'sl170', ticketId, account? }
   - The subscriber's pin (found by `from`, else by account number) takes `to`.
   - Another pin that still carries `to` (the former owner of the re-used modem)
     gives it up: its PPPoE is cleared and it is marked disconnected, with a note.
   - The old account (`from`, in the defective modem) is a spare: no pin keeps it.
   Safe to call again: a pin already on `to` is reported as done. */
const PPPOE_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const manilaDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const addNote = (notes, line) => (notes ? notes + '\n' : '') + line;

/* Modem pulled out (non-payment, cancelled): the subscriber's pin is marked
   disconnected with a note. If the drop cable was removed too, the NAP port is
   freed for the next subscriber. The PPPoE stays on the pin (billing still has it
   on the old record); the next installation with that modem takes it over.
     body: { username, reason, ticketId, freePort } */
router.post('/pppoe-pullout', async (req, res, next) => {
  const b = req.body || {};
  const u = String(b.username || '').trim().toLowerCase();
  if (!PPPOE_RE.test(u)) return bad(res, 'a valid PPPoE username is required');
  const why = `modem pulled out — ${clean(b.reason) || 'no reason given'}${b.ticketId ? ' (' + clean(b.ticketId) + ')' : ''} ${manilaDay()}`;
  try {
    const out = await withTx(async (client) => {
      const rows = (await client.query('SELECT * FROM subscribers WHERE lower(pppoe_username) = $1 FOR UPDATE', [u])).rows;
      if (!rows.length) return { ok: true, status: 'skipped', detail: `no pin on the map carries ${u}` };
      const sub = rows[0];
      const already = (sub.notes || '').includes(why);
      let portFreed = false;
      if (b.freePort && sub.port_id) {
        await client.query(`UPDATE ports SET status = 'free', reserved_for = NULL, reserved_at = NULL WHERE id = $1`, [sub.port_id]);
        await client.query('UPDATE subscribers SET port_id = NULL WHERE id = $1', [sub.id]);
        portFreed = true;
      }
      await client.query(`UPDATE subscribers SET status = 'disconnected', notes = $2, updated_at = now() WHERE id = $1`,
        [sub.id, already ? sub.notes : addNote(sub.notes, why)]);
      return { ok: true, status: 'done', detail: `${sub.name}'s pin marked disconnected${portFreed ? ' and its NAP port freed' : ''}` };
    });
    res.json(out);
  } catch (e) { next(e); }
});

router.post('/pppoe-swap', async (req, res, next) => {
  const b = req.body || {};
  const from = String(b.from || '').trim().toLowerCase();
  const to = String(b.to || '').trim().toLowerCase();
  const ticketId = clean(b.ticketId) || '';
  const account = clean(b.account) || '';
  if (!PPPOE_RE.test(to)) return bad(res, 'a valid new PPPoE username ("to") is required');
  if (from && !PPPOE_RE.test(from)) return bad(res, '"from" is not a valid PPPoE username');
  if (from === to) return res.json({ ok: true, status: 'skipped', detail: `old and new PPPoE are the same (${to})` });

  try {
    const out = await withTx(async (client) => {
      const one = async (sql, args) => (await client.query(sql, args)).rows;
      let subs = from ? await one('SELECT * FROM subscribers WHERE lower(pppoe_username) = $1 FOR UPDATE', [from]) : [];
      if (!subs.length && account) subs = await one('SELECT * FROM subscribers WHERE account_no = $1 FOR UPDATE', [account]);
      const onTo = await one('SELECT * FROM subscribers WHERE lower(pppoe_username) = $1 FOR UPDATE', [to]);

      if (!subs.length) {
        if (onTo.length) {
          return { status: 'skipped', subscriber: onTo[0], detail: `${onTo[0].name}'s pin is already on ${to}` };
        }
        return { status: 'skipped', detail: `no pin on the map has ${from || 'account ' + account} — nothing to change` };
      }
      if (subs.length > 1) return { code: 409, error: `${subs.length} pins match account ${account} — fix that on the map` };
      const sub = subs[0];
      const why = `modem replaced${ticketId ? ' (' + ticketId + ')' : ''} ${manilaDay()}`;

      /* the re-used modem's former owner gives the account up */
      let freed = null;
      const holder = onTo.find(s => s.id !== sub.id);
      if (holder) {
        const st = holder.status === 'active' ? 'disconnected' : holder.status;
        const r = await one(
          `UPDATE subscribers SET pppoe_username = NULL, status = $2, notes = $3, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [holder.id, st, addNote(holder.notes, `PPPoE ${to} moved to ${sub.name} — ${why}`)]);
        freed = r[0];
      }

      const r = await one(
        `UPDATE subscribers SET pppoe_username = $2, notes = $3, updated_at = now() WHERE id = $1 RETURNING *`,
        [sub.id, to, addNote(sub.notes, `PPPoE ${sub.pppoe_username || '(none)'} → ${to} — ${why}`)]);
      return {
        status: 'done', subscriber: r[0], freed,
        detail: `${sub.name}'s pin: PPPoE ${sub.pppoe_username || '(none)'} → ${to}` +
          (freed ? `; ${freed.name}'s pin gave up ${to} (marked ${freed.status})` : ''),
      };
    });
    if (out.error) return res.status(out.code).json({ ok: false, error: out.error });
    console.log(`[pppoe-swap] ${out.status}: ${out.detail}`);
    res.json({ ok: true, ...out });
  } catch (e) {
    if (e && e.code === '23505') return res.status(409).json({ ok: false, error: `${to} is on another pin that changed at the same moment — retry` });
    next(e);
  }
});

/* Adds a box's area code to billing's Area list (through the monitor), so the
   first subscriber hung off a box placed by hand on the map is not refused by
   billing. Called by the map right after a box is saved. Idempotent at the
   billing end: an area billing already has is reported, not duplicated.
   The billing area is the box's Area code, or its name when that is blank —
   the same value the ticketing system files subscribers under. */
const BILLING_AREA_TYPES = ['NAP', 'SPLITTER'];
router.post('/billing-areas/register', async (req, res, next) => {
  try {
    const id = String((req.body || {}).deviceId || '');
    const r0 = await query('SELECT id, type, name, area, status FROM devices WHERE id = $1', [id]);
    if (!r0.rowCount) return res.status(404).json({ error: 'device not found' });
    const d = r0.rows[0];
    const area = clean(d.area) || clean(d.name);
    if (!BILLING_AREA_TYPES.includes(d.type) || !area) return res.json({ ok: true, skipped: 'not a NAP box' });
    if (d.status === 'planned') return res.json({ ok: true, skipped: 'planned' });   // added once it is built
    if (!MONITOR_URL || !MONITOR_TOKEN) return res.json({ ok: false, off: true, error: 'billing is not connected to the map' });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const r = await fetch(MONITOR_URL + '/api/billing-area', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': MONITOR_TOKEN },
        body: JSON.stringify({ area }),
        signal: ctl.signal,
      });
      const out = await r.json().catch(() => ({}));
      if (!(r.ok && out.ok)) return res.status(502).json({ ok: false, area, error: out.error || ('billing returned HTTP ' + r.status) });
      console.log(`[area] ${d.name}: "${out.area || area}" ${out.created ? 'added to' : 'already in'} billing`);
      res.json({ ok: true, area: out.area || area, created: !!out.created });
    } catch (e) {
      res.status(502).json({ ok: false, area, error: e.name === 'AbortError' ? 'billing did not answer in time' : 'cannot reach the monitor' });
    } finally { clearTimeout(timer); }
  } catch (e) { next(e); }
});

/* Feeds the Area dropdown on the device form. Counts only — no subscriber
   details cross this boundary, because a dropdown does not need them. */
router.get('/billing-areas', async (req, res) => {
  if (!MONITOR_URL || !MONITOR_TOKEN) {
    return res.json({ configured: false, areas: [], naps: [] });
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(MONITOR_URL + '/api/naps', {
      headers: { 'x-api-key': MONITOR_TOKEN },
      signal: ctl.signal,
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(502).json({ configured: true, error: out.error || ('monitor returned HTTP ' + r.status), areas: [], naps: [] });
    }
    res.json({ configured: true, areas: out.areas || [], naps: out.naps || [], meta: out.meta || null });
  } catch (e) {
    res.status(502).json({
      configured: true,
      error: e.name === 'AbortError' ? 'the monitor did not answer in time' : 'cannot reach the monitor',
      areas: [], naps: [],
    });
  } finally {
    clearTimeout(timer);
  }
});

module.exports = { router, loadNetwork };
