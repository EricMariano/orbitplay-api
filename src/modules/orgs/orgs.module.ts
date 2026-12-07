import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OrgsController } from './orgs.controller';
import { OrgsRepository } from './orgs.repository';
import { OrgsService } from './orgs.service';

@Module({
  // AuthModule exports PasswordService (hashing the placeholder password of an
  // invited member) and the cohesive InviteService / PasswordResetService that
  // OrgsService depends on (B-15) — no longer the whole AuthService. Services,
  // never repositories (module boundary rule).
  imports: [AuthModule],
  controllers: [OrgsController],
  providers: [OrgsService, OrgsRepository],
  exports: [OrgsService],
})
export class OrgsModule {}
