import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { decodeBase64Url } from "hono/utils/encode";
import type { PushSubscription } from "../utils/web_push";
import { validBindingId, validPushEndpoint, webPushEnabled, webPushSetting } from "../email/web_push";
import { addressExpiryTime, isAddressExpiryEnabled } from "../utils/address_expiry";

const api = new Hono<HonoCustomType>();
const DAY = 86400000;

api.use("*", bodyLimit({
    maxSize: 4096,
    onError: c => c.text("Payload too large", 413),
}), async (c, next) => {
    if (c.req.method !== "DELETE" && !webPushEnabled(c.env)) return c.notFound();
    const { address } = await c.req.json<{ address: string }>();
    if (address !== c.get("jwtPayload").address) return c.text("Mailbox changed", 409);
    await next();
});

api.post("/check", async c => {
    const { bindingId } = await c.req.json<{ bindingId: string }>();
    if (!bindingId || typeof bindingId !== "string") return c.text("Missing binding ID", 400);
    const setting = await webPushSetting.get(c.env.DB, c.get("jwtPayload").address_id);
    return c.json({ active: setting?.bindingId === bindingId });
});

api.on(["POST", "PUT"], "/", async c => {
    const { address_id } = c.get("jwtPayload");
    const { subscription, bindingId } = await c.req.json<{
        subscription: PushSubscription;
        bindingId?: string;
    }>();
    const { endpoint, keys, expirationTime } = subscription ?? {};
    if (!validPushEndpoint(endpoint) || typeof keys?.auth !== "string" || typeof keys.p256dh !== "string"
        || !/^[\w-]{22}$/.test(keys.auth) || !/^B[\w-]{86}$/.test(keys.p256dh)
        || (expirationTime != null && (!Number.isSafeInteger(expirationTime) || expirationTime <= Date.now()))) {
        return c.text("Invalid push subscription", 400);
    }
    const key = decodeBase64Url(keys.p256dh);
    try {
        await crypto.subtle.importKey("raw", key, { name: "ECDH", namedCurve: "P-256" }, false, []);
    } catch {
        return c.text("Invalid push key", 400);
    }
    const addressExpiresAt = isAddressExpiryEnabled(c)
        ? await c.env.DB.prepare("SELECT expires_at FROM address WHERE id = ?").bind(address_id).first<string>("expires_at")
        : null;
    const now = Date.now();
    const limit = Math.min(
        expirationTime ?? Infinity,
        addressExpiresAt ? addressExpiryTime(addressExpiresAt) : Infinity
    );
    if (limit <= now || Number.isNaN(limit)) return c.text("Invalid expiration", 400);
    const expiresAt = Math.min(now + 180 * DAY, limit);
    const renewAt = expiresAt < limit ? expiresAt - 30 * DAY : expiresAt;
    const data = { endpoint, expirationTime, keys: { auth: keys.auth, p256dh: keys.p256dh } };
    if (c.req.method === "PUT") {
        if (!bindingId || typeof bindingId !== "string") return c.text("Missing binding ID", 400);
        const renewed = await webPushSetting.save(c.env.DB, address_id, { bindingId, subscription: data }, expiresAt,
            { path: "$.bindingId", expected: bindingId });
        return c.json(renewed ? { bindingId, expiresAt, renewAt } : null);
    }

    if (bindingId !== undefined && !validBindingId(bindingId)) {
        return c.text("Invalid binding ID", 400);
    }
    const id = bindingId ?? crypto.randomUUID();
    const registered = await webPushSetting.register(c.env.DB, address_id, { bindingId: id, subscription: data }, expiresAt);
    if (!registered) return c.text("Registration cancelled", 409);
    return c.json({ bindingId: id, expiresAt, renewAt });
});

api.delete("/", async c => {
    const { bindingId, unconfirmed } = await c.req.json<{ bindingId: string; unconfirmed?: boolean }>();
    if (!validBindingId(bindingId)) return c.text("Invalid binding ID", 400);
    const { address_id } = c.get("jwtPayload");
    await webPushSetting.revoke(c.env.DB, address_id, bindingId, unconfirmed);
    return c.json({ success: true });
});

export default api;
