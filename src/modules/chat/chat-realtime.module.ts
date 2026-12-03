import { Global, Module } from '@nestjs/common';
import { ChatRealtimeService } from './chat.realtime';

/**
 * Global so the modules that change who may see a chat (orgs: member removed
 * or disabled; games: game left the catalog) can evict live sockets without
 * importing ChatModule, which already imports GamesModule (it would be
 * circular). Same reason DashboardKpiCache lives in the global RedisModule.
 */
@Global()
@Module({
  providers: [ChatRealtimeService],
  exports: [ChatRealtimeService],
})
export class ChatRealtimeModule {}
