import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Service, distanceMeters, now, today } from "./service.ts";
import { assert } from "./auth.ts";
import type { User } from "../../../packages/shared/src/index.ts";
const pointSchema = z
  .object({
    id: z.string().uuid(),
    observedAt: z.iso.datetime(),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(10000),
    battery: z.number().int().min(0).max(100).nullable().optional(),
    mocked: z.boolean().default(false),
  })
  .strict();
export class Tracking {
  constructor(private s: Service) {}
  async start(u: User, deviceId: string, startedAt = now()) {
    assert(
      !Number.isNaN(Date.parse(startedAt)),
      400,
      "Invalid shift start time",
    );
    startedAt = new Date(startedAt).toISOString();
    assert(
      typeof deviceId === "string" &&
        deviceId.length >= 8 &&
        deviceId.length <= 128,
      400,
      "Invalid device ID",
    );
    const prior = await this.s.store.get(
      "SELECT * FROM shifts WHERE tenant_id=? AND user_id=? AND ended_at IS NULL",
      u.tenantId,
      u.id,
    );
    if (prior) {
      if (prior.device_id === deviceId) return prior;
      // The same user is starting on a new device (reinstall, cleared data or
      // a new phone), so the old shift can never be ended from its device.
      // Close it at its last known activity instead of blocking the user.
      const last = await this.s.store.get(
        "SELECT MAX(observed_at) AS time FROM points WHERE shift_id=?",
        prior.id,
      );
      await this.s.store.run(
        "UPDATE shifts SET ended_at=? WHERE id=?",
        last?.time || prior.started_at,
        prior.id,
      );
      await this.s.audit(u, "shift.ended", prior.id);
    }
    assert(
      !Number.isNaN(Date.parse(startedAt)) &&
        Date.parse(startedAt) <= Date.now() + 120000 &&
        Date.now() - Date.parse(startedAt) <= 86400000,
      400,
      "Shift start must be within the last 24 hours",
    );
    const planDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(startedAt));
    assert(
      (await this.s.list(u, "dayplan", { date: planDate, ownerId: u.id }))
        .length > 0,
      409,
      "Submit today’s day plan before starting tracking",
    );
    const id = randomUUID();
    await this.s.store.run(
      "INSERT INTO shifts VALUES(?,?,?,?,NULL,?)",
      id,
      u.tenantId,
      u.id,
      startedAt,
      deviceId,
    );
    await this.s.audit(u, "shift.started", id);
    return await this.s.store.get("SELECT * FROM shifts WHERE id=?", id);
  }
  async shift(u: User, id: string) {
    const row = await this.s.store.get(
      "SELECT * FROM shifts WHERE id=? AND tenant_id=? AND user_id=?",
      id,
      u.tenantId,
      u.id,
    );
    assert(row, 404, "Shift not found");
    return row;
  }
  async end(u: User, id: string, endedAt = now()) {
    const r = await this.shift(u, id);
    assert(!Number.isNaN(Date.parse(endedAt)), 400, "Invalid shift end time");
    endedAt = new Date(endedAt).toISOString();
    assert(
      !Number.isNaN(Date.parse(endedAt)) &&
        Date.parse(endedAt) >= Date.parse(r.started_at) &&
        Date.parse(endedAt) <= Date.now() + 120000,
      400,
      "Invalid shift end time",
    );
    const last = await this.s.store.get(
      "SELECT MAX(observed_at) AS time FROM points WHERE shift_id=?",
      id,
    );
    assert(
      !last?.time || Date.parse(endedAt) >= Date.parse(last.time),
      409,
      "Shift end cannot precede uploaded locations",
    );
    if (!r.ended_at) {
      await this.s.store.run(
        "UPDATE shifts SET ended_at=? WHERE id=?",
        endedAt,
        id,
      );
      await this.s.audit(u, "shift.ended", id);
    }
    return await this.shift(u, id);
  }
  async points(u: User, id: string, input: any) {
    const shift = await this.shift(u, id);
    const batch = z.array(pointSchema).min(1).max(500).parse(input);
    let inserted = 0;
    for (const p of batch) {
      p.observedAt = new Date(p.observedAt).toISOString();
      const t = Date.parse(p.observedAt);
      assert(
        t >= Date.parse(shift.started_at) - 5000 &&
          t <= Date.now() + 120000 &&
          (!shift.ended_at || t <= Date.parse(shift.ended_at)),
        400,
        "Location time falls outside the shift",
      );
      assert(
        Date.now() - t <= (await this.s.policies(u)).retentionDays * 86400000,
        400,
        "Location is outside the retention period",
      );
      const old = await this.s.store.get(
        "SELECT * FROM points WHERE tenant_id=? AND user_id=? AND id=?",
        u.tenantId,
        u.id,
        p.id,
      );
      if (old) {
        assert(
          old.shift_id === id &&
            old.observed_at === p.observedAt &&
            old.latitude === p.latitude &&
            old.longitude === p.longitude &&
            old.accuracy === p.accuracy &&
            old.mocked === Number(p.mocked),
          409,
          "Location ID was reused with different content",
        );
        continue;
      }
      await this.s.store.run(
        "INSERT INTO points VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        p.id,
        u.tenantId,
        u.id,
        id,
        p.observedAt,
        now(),
        p.latitude,
        p.longitude,
        p.accuracy,
        p.battery ?? null,
        Number(p.mocked),
      );
      inserted++;
    }
    return { accepted: batch.length, inserted };
  }
  async event(u: User, id: string, event: string, observedAt: string) {
    await this.shift(u, id);
    assert(
      [
        "location_disabled",
        "permission_denied",
        "service_started",
        "service_stopped",
        "app_opened",
        "reboot_detected",
      ].includes(event),
      400,
      "Unknown device event",
    );
    assert(
      !Number.isNaN(Date.parse(observedAt)) &&
        Date.parse(observedAt) <= Date.now() + 120000,
      400,
      "Invalid event time",
    );
    await this.s.store.run(
      "INSERT INTO device_events VALUES(?,?,?,?,?,?)",
      randomUUID(),
      u.tenantId,
      u.id,
      id,
      event,
      observedAt,
    );
    return { ok: true };
  }
  async view(u: User, userId: string, date: string) {
    await this.s.user(u, userId);
    assert(/^\d{4}-\d{2}-\d{2}$/.test(date), 400, "Invalid date");
    const policy = await this.s.policies(u);
    const dayStart = new Date(date + "T00:00:00+05:30").getTime();
    // Tracking window (default 11:00 to midnight, Asia/Kolkata)
    const winFrom = dayStart + policy.trackingStartHour * 3600000,
      winTo = dayStart + policy.trackingEndHour * 3600000;
    const from = new Date(winFrom).toISOString(),
      to = new Date(winTo).toISOString();
    const points = await this.s.store.all(
      "SELECT * FROM points WHERE tenant_id=? AND user_id=? AND observed_at>=? AND observed_at<? ORDER BY observed_at,id",
      u.tenantId,
      userId,
      from,
      to,
    );
    const maxGap = policy.staleAfterMinutes * 60000;
    const events = await this.s.store.all(
      "SELECT * FROM device_events WHERE tenant_id=? AND user_id=? AND observed_at>=? AND observed_at<? ORDER BY observed_at",
      u.tenantId,
      userId,
      from,
      to,
    );
    const offEvents = new Set(["service_stopped", "reboot_detected"]);
    const gpsEvents = new Set(["location_disabled", "permission_denied"]);
    const gaps: {
      from: string;
      to: string;
      minutes: number;
      reason: "phone_off" | "gps_off" | "no_data";
    }[] = [];
    let km = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      const duration = Date.parse(b.observed_at) - Date.parse(a.observed_at);
      if (duration > maxGap) {
        const inside = events.filter(
          (e: any) =>
            e.observed_at >= a.observed_at && e.observed_at <= b.observed_at,
        );
        gaps.push({
          from: a.observed_at,
          to: b.observed_at,
          minutes: Math.round(duration / 60000),
          reason: inside.some((e: any) => offEvents.has(e.event))
            ? "phone_off"
            : inside.some((e: any) => gpsEvents.has(e.event))
              ? "gps_off"
              : "no_data",
        });
      }
      if (
        !a.mocked &&
        !b.mocked &&
        a.accuracy <= policy.maxAccuracyMeters &&
        b.accuracy <= policy.maxAccuracyMeters &&
        duration <= maxGap
      )
        km +=
          distanceMeters(a.latitude, a.longitude, b.latitude, b.longitude) /
          1000;
    }
    // Offline captures: fixes recorded on the phone without network and
    // uploaded later. They keep their original time, so the route is complete.
    const offlineSyncs: {
      from: string;
      to: string;
      points: number;
      minutes: number;
      syncedAt: string;
    }[] = [];
    let run: any[] = [];
    const flush = () => {
      if (run.length) {
        const first = run[0].observed_at,
          last = run[run.length - 1].observed_at;
        offlineSyncs.push({
          from: first,
          to: last,
          points: run.length,
          minutes: Math.max(
            1,
            Math.round((Date.parse(last) - Date.parse(first)) / 60000),
          ),
          syncedAt: run.reduce(
            (m, p) => (p.received_at > m ? p.received_at : m),
            run[0].received_at,
          ),
        });
      }
      run = [];
    };
    for (const p of points) {
      if (Date.parse(p.received_at) - Date.parse(p.observed_at) > 120000)
        run.push(p);
      else flush();
    }
    flush();
    // Stops: staying within the stop radius. Long stops at a customer are visits,
    // other long stops are breaks.
    const customers = (
      await this.s.store.all(
        "SELECT data FROM records WHERE tenant_id=? AND kind='customer' AND deleted=0",
        u.tenantId,
      )
    )
      .map((r: any) => JSON.parse(r.data))
      .filter((c: any) => typeof c.latitude === "number");
    const place = (lat: number, lng: number) => {
      let best: any = null,
        bestD = 150;
      for (const c of customers) {
        const d = distanceMeters(lat, lng, c.latitude, c.longitude);
        if (d < bestD) {
          best = c;
          bestD = d;
        }
      }
      return best
        ? { name: best.name || "Customer", atCustomer: true }
        : { name: `${lat.toFixed(4)}, ${lng.toFixed(4)}`, atCustomer: false };
    };
    const stops: {
      from: string;
      to: string;
      minutes: number;
      latitude: number;
      longitude: number;
      place: string;
      kind: "visit" | "break";
    }[] = [];
    const closeStop = (cluster: any[]) => {
      if (cluster.length < 2) return;
      const minutes = Math.round(
        (Date.parse(cluster.at(-1).observed_at) -
          Date.parse(cluster[0].observed_at)) /
          60000,
      );
      if (minutes < policy.breakMinMinutes) return;
      const lat = cluster.reduce((t, p) => t + p.latitude, 0) / cluster.length,
        lng = cluster.reduce((t, p) => t + p.longitude, 0) / cluster.length;
      const found = place(lat, lng);
      stops.push({
        from: cluster[0].observed_at,
        to: cluster.at(-1).observed_at,
        minutes,
        latitude: lat,
        longitude: lng,
        place: found.name,
        kind: found.atCustomer ? "visit" : "break",
      });
    };
    let cluster: any[] = [];
    for (const p of points) {
      const last = cluster.at(-1);
      if (
        last &&
        distanceMeters(
          cluster[0].latitude,
          cluster[0].longitude,
          p.latitude,
          p.longitude,
        ) <= policy.stopRadiusMeters &&
        Date.parse(p.observed_at) - Date.parse(last.observed_at) <= maxGap
      )
        cluster.push(p);
      else {
        closeStop(cluster);
        cluster = [p];
      }
    }
    closeStop(cluster);
    const sum = (list: { minutes: number }[]) =>
      list.reduce((t, x) => t + x.minutes, 0);
    const last = points.at(-1);
    const shift = await this.s.store.get(
      "SELECT * FROM shifts WHERE tenant_id=? AND user_id=? AND started_at<? AND (ended_at IS NULL OR ended_at>=?) ORDER BY started_at DESC LIMIT 1",
      u.tenantId,
      userId,
      to,
      from,
    );
    const state = !shift
      ? "not_started"
      : shift.ended_at
        ? "ended"
        : !last
          ? "awaiting_fix"
          : Date.now() - Date.parse(last.observed_at) > maxGap
            ? "stale"
            : "live";
    return {
      userId,
      date,
      window: { from, to },
      points,
      gaps,
      stops,
      offlineSyncs,
      summary: {
        breakMinutes: sum(stops.filter((x) => x.kind === "break")),
        visitMinutes: sum(stops.filter((x) => x.kind === "visit")),
        phoneOffMinutes: sum(gaps.filter((x) => x.reason === "phone_off")),
        gpsOffMinutes: sum(gaps.filter((x) => x.reason === "gps_off")),
        noDataMinutes: sum(gaps.filter((x) => x.reason === "no_data")),
        offlineCapturedPoints: offlineSyncs.reduce((t, x) => t + x.points, 0),
      },
      km: Math.round(km * 100) / 100,
      lastFix: last ?? null,
      state,
      shift: shift ?? null,
      events,
    };
  }
  async overview(u: User, date: string) {
    const reps = (await this.s.users(u)).filter((x) => x.role === "rep");
    return Promise.all(
      reps.map(async (user) => {
        const r = await this.view(u, user.id, date);
        return {
          ...r,
          points: undefined,
          events: undefined,
          stops: undefined,
          name: user.name,
        };
      }),
    );
  }
}
