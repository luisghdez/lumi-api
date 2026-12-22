import { FastifyInstance } from "fastify";
import admin from "firebase-admin";
import { db } from "../config/firebaseConfig";
import { parseRevenueCatReceipt, webhookAuthorized } from "../services/revenueCatEvent";

export default async function revenueCatWebhookRoutes(fastify: FastifyInstance) {
  fastify.post("/webhooks/revenuecat", async (request, reply) => {
    const secret = process.env.REVENUECAT_WEBHOOK_AUTH_HEADER;
    if (!secret) {
      request.log.error("RevenueCat webhook secret is not configured");
      return reply.code(503).send({ error: "Webhook not configured" });
    }
    if (!webhookAuthorized(request.headers.authorization, secret)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const body = request.body as { event?: unknown } | undefined;
    const receipt = parseRevenueCatReceipt(body?.event);
    if (!receipt) return reply.code(400).send({ error: "Invalid webhook event" });

    const eventRef = db.collection("revenueCatWebhookEvents").doc(receipt.id);
    const duplicate = await db.runTransaction(async (tx) => {
      if ((await tx.get(eventRef)).exists) return true;
      const candidates = await Promise.all(receipt.candidateIds.map(async (id) => ({
        id, snapshot: await tx.get(db.collection("users").doc(id)),
      })));
      // These IDs correlate analytics only, never authorize access. For a transfer,
      // the event has no single owner, so leave the receipt unattributed.
      const user = candidates.find((candidate) => candidate.snapshot.exists);
      tx.create(eventRef, {
        eventId: receipt.id, type: receipt.type, userId: user?.id ?? null,
        environment: receipt.environment, productId: receipt.productId,
        eventTimestampMs: receipt.eventTimestampMs,
        receivedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      tx.create(db.collection("analyticsEvents").doc(), {
        type: "subscription_webhook_received", eventId: receipt.id,
        eventType: receipt.type, userId: user?.id ?? null,
        environment: receipt.environment,
        occurredAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return false;
    });

    return reply.code(200).send({ received: true, duplicate });
  });
}
