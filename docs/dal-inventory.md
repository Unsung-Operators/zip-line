# DAL inventory (generated from packages/db, epic #1 / #19)

The 182 Prisma models grouped by the `packages/db/src` area whose code reads or writes them. A model touched from several areas is listed under each. "Raw SQL" counts `$queryRaw`/`$executeRaw` call sites. Postgres-only features are detected by pattern, so treat them as a floor, not a complete list.

Conversion order: fewest raw SQL and Postgres-only features first, which also tracks least upstream churn (small, self-contained areas), then the entangled ones (runs, threads, spaces) last. The `no-direct-prisma` check (scripts/checks) lists the application files that still call Prisma directly; each area conversion shrinks that baseline.

| Order | Area       | Files | Models | Raw SQL | Postgres-only features                                                             |
| ----- | ---------- | ----- | ------ | ------- | ---------------------------------------------------------------------------------- |
| 1     | root       | 1     | 0      | 0       | row-level security                                                                 |
| 2     | messaging  | 2     | 9      | 2       | advisory locks                                                                     |
| 3     | models     | 3     | 6      | 1       | FOR UPDATE / SKIP LOCKED, row-level security                                       |
| 4     | pages      | 3     | 5      | 1       | FOR UPDATE / SKIP LOCKED, row-level security                                       |
| 5     | artifacts  | 6     | 15     | 4       | FOR UPDATE / SKIP LOCKED, advisory locks                                           |
| 6     | history    | 5     | 9      | 4       | full-text / trigram, jsonb operators, row-level security                           |
| 7     | account    | 9     | 34     | 3       | FOR UPDATE / SKIP LOCKED, row-level security                                       |
| 8     | encryption | 5     | 5      | 6       | FOR UPDATE / SKIP LOCKED, jsonb operators, row-level security                      |
| 9     | speech     | 1     | 2      | 6       | FOR UPDATE / SKIP LOCKED, advisory locks, jsonb operators, row-level security      |
| 10    | computers  | 2     | 5      | 15      | advisory locks, row-level security                                                 |
| 11    | runs       | 11    | 9      | 10      | FOR UPDATE / SKIP LOCKED, row-level security, window/aggregate SQL                 |
| 12    | database   | 12    | 3      | 14      | row-level security                                                                 |
| 13    | threads    | 17    | 16     | 23      | FOR UPDATE / SKIP LOCKED, jsonb operators, row-level security                      |
| 14    | bots       | 16    | 23     | 22      | FOR UPDATE / SKIP LOCKED, advisory locks, jsonb operators, row-level security      |
| 15    | billing    | 12    | 22     | 31      | FOR UPDATE / SKIP LOCKED, advisory locks, row-level security, window/aggregate SQL |
| 16    | spaces     | 17    | 52     | 38      | FOR UPDATE / SKIP LOCKED, advisory locks, row-level security                       |

## Models by area

- **root**: (none)
- **messaging**: Bot, ExternalConversation, ExternalMessage, MessagingIdentity, MessagingInstallation, MessagingLinkCode, SpaceMember, Thread, User
- **models**: SpaceMember, SpaceVoicePreference, UserModelCredential, UserModelPreference, UserVoiceCredential, UserVoicePreference
- **pages**: Page, PageImage, PageReaderState, PageRevisionRequest, SpaceMember
- **artifacts**: Board, Collection, CollectionRecord, CollectionRecordActivity, CollectionRecordKey, CollectionRecordRelation, MeetingCalendarBooking, MeetingSession, Page, Routine, Secret, SidebarPin, Space, Ticket, TicketComment
- **history**: Artifact, Event, MemoryDocument, MemoryRevision, Message, PrunedMessageNonce, Run, SteeringMessage, Thread
- **account**: Account, AgentSkill, Artifact, AuditEvent, Board, Bot, BotSection, ChatGroup, DeploymentSettings, EmailSend, Event, Member, MemberMemoryDocument, MemberMemoryRevision, MemoryDocument, MemoryRevision, Message, MessagingIdentity, Organization, Page, PageVersion, Passkey, Routine, Run, ScratchpadItem, SecurityEvent, Session, Space, SpaceMember, SteeringMessage, Thread, Ticket, TicketComment, User
- **encryption**: Secret, Space, SpaceKey, UserModelCredential, UserVoiceCredential
- **speech**: Space, SpeechCost
- **computers**: Bot, Computer, ComputerExecutionLease, ComputerRun, SpaceMember
- **runs**: Attempt, Event, ExternalEffect, Message, RoutineItem, Run, Secret, SteeringMessage, Task
- **database**: Session, Space, SpaceMember
- **threads**: Artifact, Attempt, Bot, ChatGroup, Computer, Event, ExternalEffect, Message, MessagingIdentity, PrunedMessageNonce, Run, SteeringMessage, Task, Thread, ThreadRead, User
- **bots**: ActionApprovalRule, ActionAutoReviewPreference, Bot, BotEmailAddress, BotEmailSend, BotSection, BrowserProfile, ChatGroup, DeploymentSettings, McpServer, MemoryDocument, MemorySuggestion, Message, MessagingIdentity, MessagingLinkCode, Run, SpaceMember, SpaceMemoryConfig, TaughtSkill, Thread, User, UserActionApprovalRule, UserActionAutoReviewPreference
- **billing**: AccessGrant, BillingAccount, BillingAuditEvent, Bot, Computer, ComputerAllowanceGrant, DeploymentSettings, MediaCharge, Member, ModelCreditAccount, ModelCreditEntry, ModelCreditLot, Organization, Payment, PaymentWallet, Purchase, Space, SpaceMember, SpendingLimit, UsageRecord, User, VaultCredential
- **spaces**: ActionApprovalRule, ActionAutoReviewPreference, AgentSkill, AgentSkillSpace, Artifact, Bot, BotMcpServer, BotSecret, BotSection, CapabilityInstall, CapabilityInstallSpace, ChatGroup, ChatGroupMember, Computer, ComputerExecutionLease, Connection, Event, ExternalConversation, Invitation, McpOAuthSession, McpServer, McpServerSpace, Member, MemoryDocument, Message, MessagingIdentity, MessagingInstallSession, MessagingInstallation, MessagingLinkCode, ModelOAuthSession, NotificationPreference, Organization, Routine, Run, Secret, SecurityEvent, Space, SpaceInvite, SpaceMember, SpaceModelRoleChoice, SpacePolicy, SpaceSettingOverride, SpaceVoicePreference, SteeringMessage, Thread, User, UserActionApprovalRule, UserActionAutoReviewPreference, UserModelRoleChoice, UserVoicePreference, VaultCredential, VaultCredentialBot

Models not referenced by name in `packages/db/src` (72; used only through relations or from application code): AiDataConsent, AiDataDecline, SignupSurvey, PushRegistration, CallPushDevice, WorkActivityToken, WorkActivityStartToken, UserDevice, UserDeviceConnection, Verification, OauthClient, OauthResource, OauthClientResource, OauthRefreshToken, OauthAccessToken, OauthConsent, OauthClientAssertion, Jwks, ApiKey, ScimConnectionBinding, ScimIdentityTombstone, ScimSubject, ScimUser, ScimProjectionGrant, ScimGroup, ScimGroupMember, RateLimit, OrganizationModelConnection, ReferralCode, Referral, PartnerSale, PluginSubmission, AuditEventForwarding, FeedbackReport, TrustedLinkSite, SpaceModelPreference, BotDeletion, TaskCallback, CloudAgent, DeviceGrant, DeviceInvocation, NativeCalendarRequest, BotEmailMessage, EmailLabel, BotEmailMessageLabel, BotTemplateShare, AgentImport, AgentHome, ComputerUpdate, ComputerHomeVersion, HomeDeletionNotice, Lease, PageGrant, PageApp, PageComment, MessagingChannel, MessagingChannelMember, MessagingOutbound, MessagingDeliveryReceipt, AgentConnection, OrganizationLogin, OrganizationLoginGrant, VaultCredentialLimit, AgentSecret, IntegrationProviderConfig, FreeByokTier, PhoneLine, PhoneCall, MeetingAllowanceUse, MeetingCalendarConnection, MeetingCalendarAuthorization, MeetingCalendarRule

## Converted areas

- **Messages (D3, #22, part 1):** `MessageStore` (`packages/dal/src/messages`): append, get, getMany, findByClientNonce, listBefore, setBlocks, listPinned, setPinned. Postgres wraps today's code (thread row lock for pins stays in `message-store.postgres.ts`); DynamoDB key design is documented at the top of `message-store.dynamodb.ts`. Attachments are blocks inside a message, and reactions are ordinary user messages, so both ride on `append`. Callers switched: `apps/api/src/threads/thread-pins.ts`. Remaining message callers (run history assembly, `thread-message-pages`, reactions/retry/send, which are entangled with run and thread transactions) follow in later parts. On DynamoDB, per-member unread marking on append belongs to `ThreadReadStore` (D2) and is not done by `append`.
- **Scratchpad (D6, #25, part 1):** `ScratchpadStore` (`packages/dal/src/tasks`): list (by status), count, get, create, update, remove, all scoped to (space, bot, member or shared). Postgres wraps today's `scratchpad_items` queries; DynamoDB key design is at the top of `scratchpad-store.dynamodb.ts` (one partition per scratchpad, a status index key written for the strategic-initiative routine). Callers switched: `packages/adapters/src/tasks/scratchpad-tools.ts` and `runtime/context/scratchpad-context.ts` (deps take an optional `store`, defaulting to the Postgres one). Remaining D6 work, in later parts: routines and schedules (EventBridge Scheduler), action approval rules, and the other scratchpad callers (`routes/memory.ts`, strategic-initiative, account export/import/deletion).
- **Artifacts (D8, #27, part 1):** `ArtifactStore` (`packages/dal/src/files`): get, getMany, create, remove, all scoped to the space. Postgres wraps today's `artifacts` queries; DynamoDB is one item per artifact (`T#<space>#Artifact#<id>`, sk `#`), documented at the top of `artifact-store.dynamodb.ts`. Only metadata is stored; bytes stay in the object store. Callers switched: `packages/adapters/src/runs/turn/run-turn-images.ts` (`ExecutorDeps.artifactStore`, default Postgres). Not yet converted: artifact listing, version families and client-nonce dedupe (`apps/api/src/content/artifacts.ts`, `thread-artifacts.ts`), pages and page versions, memory documents and revisions, secrets metadata (encrypted-field storage on DynamoDB is still to be designed and documented), account export/import/deletion.
