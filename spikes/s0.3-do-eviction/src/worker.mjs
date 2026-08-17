// S0.3 spike: DO alarm/eviction/cost characterisation.
// THROWAWAY code — not part of the production build. See spikes/s0.3-do-eviction/README.md.
//
// Single-file ES module, deployed via `wrangler deploy`. See README.md
// "Deploy mechanism actually used" for the full history (an earlier session
// hit an expired wrangler token and had to attempt a raw API upload instead;
// that was resolved by an interactive `wrangler login`).
//
// Bump NOOP_MARKER (only) and re-deploy to force a code-update eviction of
// all live PollerDO instances under this script — that redeploy is the
// harness's eviction-forcing mechanism (documented Durable Object eviction
// cause).
const NOOP_MARKER = "v3-force-eviction-2-20260816";

import { DurableObject } from "cloudflare:workers";

const MAX_LOG = 4000;

export class PollerDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.readyPromise = ctx.blockConcurrencyWhile(async () => {
      let incarnation = (await ctx.storage.get("incarnation")) ?? 0;
      incarnation += 1;
      await ctx.storage.put("incarnation", incarnation);
      this.incarnation = incarnation;
      const incarnationLog = (await ctx.storage.get("incarnationLog")) ?? [];
      incarnationLog.push({ incarnation, ts: Date.now() });
      await ctx.storage.put("incarnationLog", incarnationLog);
    });
  }

  async fetch(request) {
    await this.readyPromise;
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["do", name, action]
    const action = parts[2];
    try {
      if (action === "start" && request.method === "POST") return await this.handleStart(request);
      if (action === "status") return await this.handleStatus();
      if (action === "sse") return await this.handleSse(url);
      if (action === "stop") return await this.handleStop();
      return new Response("not found", { status: 404 });
    } catch (err) {
      return Response.json({ error: String(err && err.stack || err) }, { status: 500 });
    }
  }

  async handleStop() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.put("stopped", true);
    return Response.json({ stopped: true, incarnation: this.incarnation });
  }

  async handleStart(request) {
    const body = await request.json();
    const config = {
      mode: body.mode, // "bounded" | "single"
      pollMs: body.pollMs ?? 35000,
      ceilingMs: body.ceilingMs ?? 240000,
      cadenceMs: body.cadenceMs ?? 500,
      stubBase: body.stubBase,
    };
    if (config.mode !== "bounded" && config.mode !== "single") {
      return Response.json({ error: "mode must be bounded|single" }, { status: 400 });
    }
    if (!config.stubBase) return Response.json({ error: "stubBase required" }, { status: 400 });
    await this.ctx.storage.put("config", config);
    await this.ctx.storage.put("stopped", false);
    const cursor = (await this.ctx.storage.get("cursor")) ?? 0;
    await this.ctx.storage.put("cursor", cursor);
    await this.ctx.storage.setAlarm(Date.now() + 50);
    return Response.json({ started: true, incarnation: this.incarnation, config, cursor, noopMarker: NOOP_MARKER });
  }

  async handleStatus() {
    const [config, cursor, cycleN, heartbeats, incarnationLog, timingLog, sseLog, stopped] = await Promise.all([
      this.ctx.storage.get("config"),
      this.ctx.storage.get("cursor"),
      this.ctx.storage.get("cycleN"),
      this.ctx.storage.get("heartbeats"),
      this.ctx.storage.get("incarnationLog"),
      this.ctx.storage.get("timingLog"),
      this.ctx.storage.get("sseLog"),
      this.ctx.storage.get("stopped"),
    ]);
    return Response.json({
      incarnation: this.incarnation,
      noopMarker: NOOP_MARKER,
      config,
      cursor: cursor ?? 0,
      cycleN: cycleN ?? 0,
      stopped: !!stopped,
      heartbeats: heartbeats ?? [],
      incarnationLog: incarnationLog ?? [],
      timingLog: timingLog ?? [],
      sseLog: sseLog ?? [],
    });
  }

  async alarm() {
    const config = await this.ctx.storage.get("config");
    const stopped = await this.ctx.storage.get("stopped");
    if (!config || stopped) return;
    const alarmStart = Date.now();
    let cursor = (await this.ctx.storage.get("cursor")) ?? 0;
    let cyclesThisAlarm = 0;

    if (config.mode === "single") {
      cursor = await this.doOnePoll(config, cursor);
      cyclesThisAlarm = 1;
      await this.ctx.storage.setAlarm(Date.now() + config.cadenceMs);
    } else if (config.mode === "bounded") {
      const deadline = alarmStart + config.ceilingMs;
      while (Date.now() < deadline) {
        const stillGoing = await this.ctx.storage.get("stopped");
        if (stillGoing) break;
        cursor = await this.doOnePoll(config, cursor);
        cyclesThisAlarm++;
      }
      await this.ctx.storage.setAlarm(Date.now() + config.cadenceMs);
    }
    const alarmEnd = Date.now();
    const timingLog = (await this.ctx.storage.get("timingLog")) ?? [];
    timingLog.push({
      incarnation: this.incarnation,
      kind: "alarm",
      mode: config.mode,
      start: alarmStart,
      end: alarmEnd,
      durMs: alarmEnd - alarmStart,
      cycles: cyclesThisAlarm,
    });
    await this.ctx.storage.put("timingLog", timingLog.slice(-MAX_LOG));
  }

  async doOnePoll(config, cursor) {
    const pollStart = Date.now();
    const stubUrl = config.stubBase + "/stub/getUpdates?cursor=" + cursor + "&pollMs=" + config.pollMs;
    const resp = await fetch(stubUrl);
    const data = await resp.json();
    const pollEnd = Date.now();
    const cycleN = ((await this.ctx.storage.get("cycleN")) ?? 0) + 1;
    await this.ctx.storage.put("cycleN", cycleN);
    const newCursor = data.cursor;
    await this.ctx.storage.put("cursor", newCursor);
    const heartbeats = (await this.ctx.storage.get("heartbeats")) ?? [];
    heartbeats.push({
      incarnation: this.incarnation,
      cycle_n: cycleN,
      prevCursor: cursor,
      cursor: newCursor,
      msgIds: (data.messages ?? []).map((m) => m.msgId),
      ts: pollEnd,
      pollDurMs: pollEnd - pollStart,
    });
    await this.ctx.storage.put("heartbeats", heartbeats.slice(-MAX_LOG));
    return newCursor;
  }

  async handleSse(url) {
    const holdMs = Math.min(Number(url.searchParams.get("holdMs") ?? 60000), 300000);
    const start = Date.now();
    const incarnationAtStart = this.incarnation;
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    this.ctx.waitUntil(
      (async () => {
        let err = null;
        try {
          while (Date.now() - start < holdMs) {
            const payload = "data: " + JSON.stringify({ ts: Date.now() }) + "\n\n";
            await writer.write(encoder.encode(payload));
            const remaining = holdMs - (Date.now() - start);
            if (remaining <= 0) break;
            await new Promise((r) => setTimeout(r, Math.min(5000, remaining)));
          }
        } catch (e) {
          err = String(e);
        } finally {
          const end = Date.now();
          const sseLog = (await this.ctx.storage.get("sseLog")) ?? [];
          sseLog.push({ incarnation: incarnationAtStart, start, end, durMs: end - start, holdMs, err });
          await this.ctx.storage.put("sseLog", sseLog);
          try {
            await writer.close();
          } catch {}
        }
      })()
    );
    return new Response(readable, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }
}

async function handleStubGetUpdates(url) {
  const cursor = Number(url.searchParams.get("cursor") ?? "0");
  const pollMs = Math.min(Number(url.searchParams.get("pollMs") ?? "35000"), 120000);
  await new Promise((resolve) => setTimeout(resolve, pollMs));
  const nextCursor = cursor + 1;
  return Response.json({
    cursor: nextCursor,
    messages: [{ msgId: cursor, ts: Date.now() }],
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/stub/getUpdates") return handleStubGetUpdates(url);
    if (url.pathname === "/") return Response.json({ ok: true, noopMarker: NOOP_MARKER });

    const m = url.pathname.match(/^\/do\/([^/]+)\/(start|status|sse|stop)$/);
    if (m) {
      const name = m[1];
      const stub = env.POLLER_DO.getByName(name);
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
