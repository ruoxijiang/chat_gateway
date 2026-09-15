// API composition root. Core owns credential encryption; this layer selects
// the concrete platform adapter and provides only Worker bindings/storage
// callbacks. Keeping that split prevents API route handlers from acquiring a
// decrypt capability while making WeChat's full lifecycle reachable here.
import { IlinkTransport, WechatAdapter, workerdFetch } from "@chat-gateway/adapter-wechat";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import {
  ClientSessionDO as CoreClientSessionDO,
  getConversationByExternalId,
  listContactsByExternalIds,
  listConversationsForClient,
} from "@chat-gateway/core";

export class ClientSessionDO extends CoreClientSessionDO {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Worker integration tests exercise route/queue contracts with their
    // deterministic fixture adapter. Deployed environments have no
    // TEST_MIGRATIONS binding and always take the concrete WeChat branch.
    if ("TEST_MIGRATIONS" in (env as object)) {
      this.configureAdapterFactory(() => new MockAdapter());
      return;
    }
    const productionEnv = env as unknown as Cloudflare.Env & { ILINK_APP_ID: string; ILINK_CDN_BASE_URL: string; MEDIA: R2Bucket; ALERT_ENVIRONMENT?: string; T12_4_FAULT_MODE?: string };
    this.configureAdapterFactory((platform) => {
      if (platform !== "wechat") {
        throw new Error(`platform \"${platform}\" is not implemented in this deployment`);
      }
      const clientId = this.requireAdapterClientId();
      const transport = new IlinkTransport({
        appId: productionEnv.ILINK_APP_ID,
        fetchImpl: workerdFetch,
        onCredentialsChange: (state) => this.persistIlinkTransportCredentials(state),
      });
      return new WechatAdapter({
        clientId,
        transport,
        inbound: {
          getAllowFrom: () => new Set(),
          onUnauthorizedDrop: () => undefined,
          persistCursor: async (cursor) => this.saveAdapterState("pollCursor", cursor),
        },
        inboundMedia: {
          bucket: productionEnv.MEDIA,
          // Deployment-only, staging-gated T12.4 drill seam. It never adds an
          // HTTP surface and only fails one inbound media operation before R2.
          injectWriteFailureOnce: String(productionEnv.ALERT_ENVIRONMENT) === "staging" && productionEnv.T12_4_FAULT_MODE === "r2_inbound_write_once",
        },
        cache: {
          listConversations: async () => (await listConversationsForClient(productionEnv.DB, clientId, { limit: 1_000 })).map((row) => ({
            id: row.id,
            externalId: row.external_id,
            type: row.type,
            displayName: row.display_name ?? undefined,
            participantExternalIds: JSON.parse(row.participants) as string[],
            contextToken: row.context_token ?? undefined,
          })),
          listContacts: async (conversationExternalId) => {
            const conversation = await getConversationByExternalId(productionEnv.DB, clientId, conversationExternalId);
            if (!conversation) return [];
            const participants = JSON.parse(conversation.participants) as string[];
            return (await listContactsByExternalIds(productionEnv.DB, clientId, participants, { limit: 1_000 }))
              .map((row) => ({ id: row.id, externalId: row.external_id, displayName: row.display_name ?? undefined }));
          },
        },
        cdnBaseUrl: productionEnv.ILINK_CDN_BASE_URL,
        pairing: {
          clientId,
          store: {
            save: (state) => this.saveAdapterState("wechatPairingReducer", state),
            clear: () => this.clearAdapterState("wechatPairingReducer"),
            setAlarm: (at) => this.setAdapterAlarm(at),
            clearAlarm: () => this.clearAdapterAlarm(),
          },
          confirmedPersistence: {
            encryptToken: (token) => this.encryptAdapterSecret(token),
            saveConfirmed: (input) => this.persistConfirmedIlinkPairing(input),
          },
        },
      });
    });
  }
}
