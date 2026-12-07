import { Controller, Get, HttpCode, HttpStatus, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../../shared/decorators/public.decorator';
import { ThrottleTier } from '../../shared/decorators/throttle-tier.decorator';
import { HealthService } from './health.service';

@ApiTags('health')
@Controller('health')
// Per IP, loose enough for Docker/orchestrator probes and monitoring, but still
// a ceiling so an anonymous caller can't use these routes to amplify load.
@ThrottleTier('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /**
   * Liveness probe. Answers 200 as long as the process is up; touches no
   * dependency. The orchestrator restarts the container on failure here, so a
   * downstream outage must NOT reach this path. This is the endpoint a Docker
   * HEALTHCHECK / Kubernetes livenessProbe should call.
   */
  @Public()
  @Get()
  @HttpCode(HttpStatus.OK)
  liveness() {
    return this.health.liveness();
  }

  /**
   * Readiness probe. Answers 200 when Postgres, Redis, storage and the job
   * queue all respond, 503 otherwise. A load balancer / Kubernetes
   * readinessProbe uses this to decide whether to route traffic to the
   * instance. The body is only `{ status }` on purpose: an anonymous caller
   * must not learn which dependency is currently down (the detail is logged
   * server-side). The result is cached for a short window in the service.
   */
  @Public()
  @Get('ready')
  @HttpCode(HttpStatus.OK)
  async ready(@Res({ passthrough: true }) res: Response) {
    const { ready } = await this.health.readiness();
    if (!ready) res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return { status: ready ? 'ok' : 'error' };
  }
}
