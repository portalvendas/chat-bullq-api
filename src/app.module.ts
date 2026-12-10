import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from './database/prisma.module';
import { MailModule } from './modules/mail/mail.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { ChannelHubModule } from './modules/channel-hub/channel-hub.module';
import { MessagingModule } from './modules/messaging/messaging.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { RoutingModule } from './modules/routing/routing.module';
import { QuickRepliesModule } from './modules/quick-replies/quick-replies.module';
import { TagsModule } from './modules/tags/tags.module';
import { ChatbotModule } from './modules/chatbot/chatbot.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { RatingsModule } from './modules/ratings/ratings.module';
import { ApiKeysModule } from './modules/api-keys/api-keys.module';
import { PublicApiModule } from './modules/public-api/public-api.module';
import { ChannelAccessModule } from './modules/iam/channel-access/channel-access.module';
import { AiAgentsModule } from './modules/ai-agents/ai-agents.module';
import { InboxViewsModule } from './modules/inbox-views/inbox-views.module';
import { PipelinesModule } from './modules/pipelines/pipelines.module';
import { MarketplacePipelineModule } from './modules/marketplace-pipeline/marketplace-pipeline.module';
import { KnowledgeModule } from './modules/ai-agents/knowledge/knowledge.module';
import { CadencesModule } from './modules/cadences/cadences.module';
import { WhatsappTemplatesModule } from './modules/whatsapp-templates/whatsapp-templates.module';
import { LeadAdsModule } from './modules/lead-ads/lead-ads.module';
import { CustomFieldsModule } from './modules/custom-fields/custom-fields.module';
import { ImportsModule } from './modules/imports/imports.module';
import { InstagramCommentsModule } from './modules/instagram-comments/instagram-comments.module';
import { WhatsappMergeModule } from './modules/whatsapp-merge/whatsapp-merge.module';
import { FunnelAuditModule } from './modules/funnel-audit/funnel-audit.module';
import { WhatsappWindowModule } from './modules/whatsapp-window/whatsapp-window.module';
import { PermissionGroupsModule } from './modules/permission-groups/permission-groups.module';
import { TinyModule } from './modules/tiny-erp/tiny.module';
import { ProposalRecoveryModule } from './modules/proposal-recovery/proposal-recovery.module';
import { CommissionsModule } from './modules/commissions/commissions.module';
import { FiscalCloseModule } from './modules/fiscal-close/fiscal-close.module';
import { LeadDistributionModule } from './modules/lead-distribution/lead-distribution.module';
import { CommercialRoutineModule } from './modules/commercial-routine/commercial-routine.module';
import { ProductivityModule } from './modules/productivity/productivity.module';
import { LeadWaitingModule } from './modules/lead-waiting/lead-waiting.module';
import { LeadCallbacksModule } from './modules/lead-callbacks/lead-callbacks.module';
import { LeadFirstContactModule } from './modules/lead-first-contact/lead-first-contact.module';
import { BroadcastModule } from './modules/broadcast/broadcast.module';
import { LeadEnrichmentModule } from './modules/lead-enrichment/lead-enrichment.module';
import { PlatformAdminModule } from './modules/platform-admin/platform-admin.module';
import { AutomationsModule } from './modules/automations/automations.module';
// ProductsModule removido — catálogo agora vive no Trivapp e é consumido
// via skill HTTP getProductPitch + CatalogSyncService. Tabela `products`
// fica órfã no DB (cleanup futuro). Não importar aqui.
import redisConfig from './config/redis.config';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [redisConfig] }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('redis.host', 'localhost'),
          port: config.get<number>('redis.port', 6379),
          password: config.get<string>('redis.password') || undefined,
        },
      }),
    }),
    PrismaModule,
    MailModule,
    // AutomationsModule is @Global — register early so every domain
    // module can inject OutboxService without explicit imports.
    AutomationsModule,
    ChannelAccessModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    RealtimeModule,
    ChannelHubModule,
    MessagingModule,
    NotificationsModule,
    RoutingModule,
    QuickRepliesModule,
    TagsModule,
    ChatbotModule,
    DashboardModule,
    RatingsModule,
    ApiKeysModule,
    PublicApiModule,
    AiAgentsModule,
    InboxViewsModule,
    PipelinesModule,
    MarketplacePipelineModule,
    KnowledgeModule,
    CadencesModule,
    WhatsappTemplatesModule,
    LeadAdsModule,
    CustomFieldsModule,
    ImportsModule,
    InstagramCommentsModule,
    WhatsappMergeModule,
    FunnelAuditModule,
    WhatsappWindowModule,
    PermissionGroupsModule,
    TinyModule,
    ProposalRecoveryModule,
    CommissionsModule,
    FiscalCloseModule,
    LeadDistributionModule,
    CommercialRoutineModule,
    ProductivityModule,
    LeadWaitingModule,
    LeadCallbacksModule,
    LeadFirstContactModule,
    BroadcastModule,
    LeadEnrichmentModule,
    PlatformAdminModule,
  ],
})
export class AppModule {}
