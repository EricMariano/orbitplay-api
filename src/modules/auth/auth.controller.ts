import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, ThrottlerGuard } from '@nestjs/throttler';
import { ZodResponse } from 'nestjs-zod';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../shared/decorators/current-user.decorator';
import { Public } from '../../shared/decorators/public.decorator';
import { ThrottleTier } from '../../shared/decorators/throttle-tier.decorator';
import type { AuthUser } from '../../shared/auth/roles';
import {
  AcceptInviteDto,
  AcceptInviteResponseDto,
  AuthUserDto,
  ForgotPasswordDto,
  InvitePreviewDto,
  InvitePreviewRequestDto,
  LoginDto,
  LoginResponseDto,
  LoginResultDto,
  MessageResponseDto,
  ResetPasswordDto,
  SignupAvailabilityDto,
  SignupAvailabilityQueryDto,
  SignupPlayerDto,
  SignupStudioDto,
} from './dto/auth.dto';
import { AuthService } from './auth.service';

/**
 * Auth endpoints. Login, password recovery and invite acceptance are
 * rate-limited per IP by the ThrottlerGuard and per identifier by AuthService
 * (both dimensions, RN + §10.2) — for login, failures per (e-mail, IP) with
 * a progressive backoff (M-06).
 * Signup availability uses a dedicated, stricter `availability` throttler.
 * Routes with one of these limits skip the global throttle (`global: true`)
 * so a hit is never counted twice; refresh, logout and me fall under it.
 * The access token is returned in the body; the refresh token is set as an
 * httpOnly cookie and rotated on every /refresh with reuse detection.
 */
@ApiTags('auth')
@Controller('auth')
@UseGuards(ThrottlerGuard)
// Skip both named throttlers by default; routes opt in with SkipThrottle({ name: false }).
@SkipThrottle({ default: true, availability: true })
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: LoginResultDto })
  login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.login(dto, req, res);
  }

  @Public()
  @Post('signup/studio')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.CREATED)
  @ZodResponse({ status: HttpStatus.CREATED, type: LoginResponseDto })
  signupStudio(
    @Body() dto: SignupStudioDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.signupStudio(dto, req, res);
  }

  @Public()
  @Post('signup/player')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.CREATED)
  @ZodResponse({ status: HttpStatus.CREATED, type: LoginResponseDto })
  signupPlayer(
    @Body() dto: SignupPlayerDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.signupPlayer(dto, req, res);
  }

  @Public()
  @Get('signup/availability')
  @SkipThrottle({ availability: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: SignupAvailabilityDto })
  checkAvailability(@Query() query: SignupAvailabilityQueryDto) {
    return this.auth.checkSignupAvailability(query.email);
  }

  @Public()
  @Post('refresh')
  @ThrottleTier('refresh')
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: LoginResponseDto })
  refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.refresh(req, res);
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: MessageResponseDto })
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.logout(req, res);
  }

  @ApiBearerAuth()
  @Get('me')
  @ZodResponse({ type: AuthUserDto })
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user);
  }

  @Public()
  @Post('password/forgot')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: MessageResponseDto })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.auth.forgotPassword(dto);
  }

  @Public()
  @Post('password/reset')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: MessageResponseDto })
  resetPassword(@Body() dto: ResetPasswordDto, @Req() req: Request) {
    return this.auth.resetPassword(dto, req);
  }

  /**
   * What an invite link opens (org, role, which form to show). POST, not GET:
   * the token stays in the body, out of access logs. Throttled per IP.
   */
  @Public()
  @Post('invite/preview')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: InvitePreviewDto })
  previewInvite(@Body() dto: InvitePreviewRequestDto) {
    return this.auth.previewInvite(dto.token);
  }

  /** Explicit acceptance of an invite — the only way `invited` becomes `active`. */
  @Public()
  @Post('invite/accept')
  @SkipThrottle({ default: false, global: true })
  @HttpCode(HttpStatus.OK)
  @ZodResponse({ type: AcceptInviteResponseDto })
  acceptInvite(@Body() dto: AcceptInviteDto, @Req() req: Request) {
    return this.auth.acceptInvite(dto, req);
  }
}
