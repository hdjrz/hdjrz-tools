/**
 * Agent Activity & Telemetry Service
 */

const ACTIVE_TIMEOUT_MS = 90 * 1000; // 90 seconds (1.5 minutes)

async function ensurePresenceTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS agent_presence (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      version TEXT DEFAULT '1.0.0',
      dev_id TEXT DEFAULT '',
      license_key TEXT DEFAULT '',
      last_seen INTEGER NOT NULL,
      is_online INTEGER DEFAULT 1
    )
  `).run();
}

async function runPresenceQuery(env, fn) {
  try {
    return await fn();
  } catch (err) {
    if (String(err && err.message || "").includes("no such table")) {
      await ensurePresenceTable(env);
      return await fn();
    }
    throw err;
  }
}

/**
 * Remove an agent presence from active roster (e.g. on sign out, tab close, or admin disconnect)
 */
export async function removeAgentPresence(env, { agent = "", devId = "", key = "" } = {}) {
  const cleanAgent = String(agent || "").trim().toLowerCase();
  const cleanDev = String(devId || "").trim();
  const cleanKey = String(key || "").trim();

  if (env.DB) {
    const clauses = [];
    const params = [];
    if (cleanDev) {
      clauses.push("dev_id = ? OR id = ?");
      params.push(cleanDev, cleanDev);
    }
    if (cleanKey) {
      clauses.push("license_key = ? OR id = ?");
      params.push(cleanKey, "key_" + cleanKey);
    }
    if (cleanAgent && cleanAgent !== "agent") {
      clauses.push("LOWER(TRIM(agent)) = ?");
      params.push(cleanAgent);
    }
    if (clauses.length > 0) {
      try {
        await runPresenceQuery(env, () =>
          env.DB.prepare(`UPDATE agent_presence SET is_online = 0 WHERE ${clauses.join(" OR ")}`)
            .bind(...params)
            .run()
        );
      } catch (e) {}
    }
    return await getActiveAgents(env);
  }

  let activeMap = {};
  try {
    const raw = await env.LICENSES.get("ACTIVE_AGENTS");
    if (raw) activeMap = JSON.parse(raw);
  } catch (e) {}

  let changed = false;
  for (const k in activeMap) {
    const item = activeMap[k];
    if (!item) continue;
    const matchDev = cleanDev && (item.devId === cleanDev || k === cleanDev);
    const matchKey = cleanKey && (item.key === cleanKey || k === "key_" + cleanKey);
    const matchAgent = cleanAgent && cleanAgent !== "agent" && String(item.agent || "").trim().toLowerCase() === cleanAgent;

    if (matchDev || matchKey || matchAgent) {
      delete activeMap[k];
      changed = true;
    }
  }

  if (changed) {
    try {
      await env.LICENSES.put("ACTIVE_AGENTS", JSON.stringify(activeMap));
    } catch (e) {}
  }

  return Object.values(activeMap);
}

/**
 * Record an agent presence heartbeat
 */
export async function recordAgentHeartbeat(env, { agent = "Agent", version = "1.0.0", devId = "", key = "" } = {}) {
  const now = Date.now();
  const cleanAgent = agent || "Agent";
  const cleanVersion = version || "1.0.0";
  const cleanDev = devId || "";
  const cleanKey = key || "";
  const id = cleanDev || (cleanKey ? "key_" + cleanKey : "agent_" + cleanAgent);

  if (env.DB) {
    try {
      await runPresenceQuery(env, () =>
        env.DB.prepare(`
          INSERT INTO agent_presence (id, agent, version, dev_id, license_key, last_seen, is_online)
          VALUES (?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(id) DO UPDATE SET
            agent = CASE WHEN excluded.agent != 'Agent' THEN excluded.agent ELSE agent_presence.agent END,
            version = excluded.version,
            dev_id = CASE WHEN excluded.dev_id != '' THEN excluded.dev_id ELSE agent_presence.dev_id END,
            license_key = CASE WHEN excluded.license_key != '' THEN excluded.license_key ELSE agent_presence.license_key END,
            last_seen = excluded.last_seen,
            is_online = 1
        `).bind(id, cleanAgent, cleanVersion, cleanDev, cleanKey, now).run()
      );
    } catch (e) {}
  } else {
    let activeMap = {};
    try {
      const raw = await env.LICENSES.get("ACTIVE_AGENTS");
      if (raw) activeMap = JSON.parse(raw);
    } catch (e) {}

    for (const k in activeMap) {
      if (!activeMap[k] || (now - (activeMap[k].lastSeen || 0)) > ACTIVE_TIMEOUT_MS) {
        delete activeMap[k];
      }
    }

    activeMap[id] = {
      agent: cleanAgent,
      version: cleanVersion,
      lastSeen: now,
      devId: cleanDev,
      key: cleanKey
    };

    try {
      await env.LICENSES.put("ACTIVE_AGENTS", JSON.stringify(activeMap));
    } catch (e) {}

    if (cleanDev && cleanAgent !== "Agent") {
      try {
        let devMap = {};
        const rawDev = await env.LICENSES.get("DEVICE_AGENTS");
        if (rawDev) devMap = JSON.parse(rawDev);
        if (devMap[cleanDev] !== cleanAgent) {
          devMap[cleanDev] = cleanAgent;
          await env.LICENSES.put("DEVICE_AGENTS", JSON.stringify(devMap));
        }
      } catch (e) {}
    }
  }

  // Only update license KV if owner or unbound deviceId actually changed
  if (cleanKey && cleanAgent !== "Agent") {
    try {
      const rawLic = await env.LICENSES.get(cleanKey);
      if (rawLic) {
        const licData = JSON.parse(rawLic);
        if (typeof licData === "object" && licData !== null) {
          if (licData.owner !== cleanAgent || (cleanDev && !licData.deviceId)) {
            licData.owner = cleanAgent;
            if (cleanDev) licData.deviceId = cleanDev;
            await env.LICENSES.put(cleanKey, JSON.stringify(licData));
          }
        }
      }
    } catch (e) {}
  }

  return await getActiveAgents(env);
}

/**
 * Retrieve active online agents
 */
export async function getActiveAgents(env) {
  const now = Date.now();

  if (env.DB) {
    try {
      const cutoff = now - ACTIVE_TIMEOUT_MS;
      const rows = await runPresenceQuery(env, () =>
        env.DB.prepare(`
          SELECT agent, version, last_seen, dev_id
          FROM agent_presence
          WHERE is_online = 1 AND last_seen >= ?
        `).bind(cutoff).all()
      );
      return (rows && rows.results ? rows.results : []).map(a => ({
        agent: a.agent || "Agent",
        version: a.version || "1.0.0",
        lastSeen: a.last_seen || now,
        devId: a.dev_id || "",
        online: true
      }));
    } catch (e) {
      return [];
    }
  }

  let activeMap = {};
  try {
    const raw = await env.LICENSES.get("ACTIVE_AGENTS");
    if (raw) activeMap = JSON.parse(raw);
  } catch (e) {}

  let modified = false;
  for (const k in activeMap) {
    if (!activeMap[k] || (now - (activeMap[k].lastSeen || 0)) > ACTIVE_TIMEOUT_MS) {
      delete activeMap[k];
      modified = true;
    }
  }

  if (modified) {
    try {
      await env.LICENSES.put("ACTIVE_AGENTS", JSON.stringify(activeMap));
    } catch (e) {}
  }

  return Object.values(activeMap).map(a => ({
    agent: a.agent || "Agent",
    version: a.version || "1.0.0",
    lastSeen: a.lastSeen || now,
    devId: a.devId || "",
    online: true
  }));
}

/**
 * Retrieve comprehensive roster of active and known fleet agents with latest ticket info
 */
export async function getAgentRoster(env) {
  const activeUsers = await getActiveAgents(env);
  const now = Date.now();
  const agentMap = new Map();

  // 1. Seed with active agents
  for (const u of activeUsers) {
    const key = (u.agent || "Agent").trim().toLowerCase();
    agentMap.set(key, {
      agent: u.agent || "Agent",
      version: u.version || "1.0.0",
      lastSeen: u.lastSeen || now,
      devId: u.devId || "",
      online: true,
      latestTicketId: null,
      latestTicketStatus: null,
      latestTicketUpdatedAt: null
    });
  }

  // 2. Fetch known agents from D1 agent_presence + legacy DEVICE_AGENTS KV fallback
  if (env.DB) {
    try {
      const presenceRows = await runPresenceQuery(env, () =>
        env.DB.prepare(`
          SELECT agent, version, last_seen, dev_id
          FROM agent_presence
          ORDER BY last_seen DESC LIMIT 300
        `).all()
      );
      if (presenceRows && presenceRows.results) {
        for (const p of presenceRows.results) {
          const name = String(p.agent || "").trim();
          if (!name || name === "Agent") continue;
          const key = name.toLowerCase();
          if (!agentMap.has(key)) {
            agentMap.set(key, {
              agent: name,
              version: p.version || "1.0.0",
              lastSeen: p.last_seen || null,
              devId: p.dev_id || "",
              online: false,
              latestTicketId: null,
              latestTicketStatus: null,
              latestTicketUpdatedAt: null
            });
          }
        }
      }
    } catch (_) {}
  }

  try {
    const rawDev = await env.LICENSES.get("DEVICE_AGENTS");
    if (rawDev) {
      const devObj = JSON.parse(rawDev);
      for (const devId in devObj) {
        const name = String(devObj[devId] || "").trim();
        if (name && name !== "Agent") {
          const key = name.toLowerCase();
          if (!agentMap.has(key)) {
            agentMap.set(key, {
              agent: name,
              version: "1.0.0",
              lastSeen: null,
              devId: devId,
              online: false,
              latestTicketId: null,
              latestTicketStatus: null,
              latestTicketUpdatedAt: null
            });
          }
        }
      }
    }
  } catch (_) {}

  // 3. Fetch known owners from issued licenses
  try {
    const list = await env.LICENSES.list({ limit: 300 });
    for (const item of list.keys) {
      if (!item.name.startsWith("HDJRZ-")) continue;
      try {
        const rawLic = await env.LICENSES.get(item.name);
        if (rawLic) {
          const lic = JSON.parse(rawLic);
          if (lic && lic.owner && lic.owner !== "—" && lic.role !== "admin") {
            const key = lic.owner.trim().toLowerCase();
            if (!agentMap.has(key)) {
              agentMap.set(key, {
                agent: lic.owner.trim(),
                version: "1.0.0",
                lastSeen: lic.lastSeen || null,
                devId: lic.deviceId || "",
                online: false,
                latestTicketId: null,
                latestTicketStatus: null,
                latestTicketUpdatedAt: null
              });
            } else if (lic.deviceId && !agentMap.get(key).devId) {
              agentMap.get(key).devId = lic.deviceId;
            }
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  // 4. Attach latest ticket info from D1
  if (env.DB) {
    try {
      const ticketRows = await env.DB.prepare(`
        SELECT agent_name, id, status, updated_at
        FROM support_tickets
        ORDER BY updated_at DESC LIMIT 100
      `).all();
      if (ticketRows && ticketRows.results) {
        for (const t of ticketRows.results) {
          const name = String(t.agent_name || "").trim();
          if (!name) continue;
          const key = name.toLowerCase();
          if (!agentMap.has(key)) {
            agentMap.set(key, {
              agent: name,
              version: "1.0.0",
              lastSeen: t.updated_at,
              devId: "",
              online: false,
              latestTicketId: t.id,
              latestTicketStatus: t.status,
              latestTicketUpdatedAt: t.updated_at
            });
          } else {
            const existing = agentMap.get(key);
            if (!existing.latestTicketId) {
              existing.latestTicketId = t.id;
              existing.latestTicketStatus = t.status;
              existing.latestTicketUpdatedAt = t.updated_at;
            }
          }
        }
      }
    } catch (_) {}
  }

  const allAgents = Array.from(agentMap.values()).sort((a, b) => {
    if (a.online && !b.online) return -1;
    if (!a.online && b.online) return 1;
    return (b.lastSeen || 0) - (a.lastSeen || 0);
  });

  return {
    activeUsers,
    allAgents
  };
}
