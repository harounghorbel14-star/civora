import { BadRequestException, Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post, Query, Req,
  ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IdentityGuard, type IdentifiedRequest, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { type Notifications, NotificationsError } from './notifications.service';
import { NOTIFICATIONS } from './tokens';

function rethrow(e: unknown): never {
  if (e instanceof NotificationsError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    throw new BadRequestException(e.message);
  }
  throw e;
}

/** P6-F8: the citizen's notifications (the in-app channel), and the office's alerts for its supervisors. */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class NotificationsController {
  constructor(@Inject(NOTIFICATIONS) private readonly n: Notifications | null, @Inject(STAFF_DIRECTORY) private readonly staff: StaffDirectory | null) {}

  private get notifications(): Notifications {
    if (!this.n) throw new ServiceUnavailableException('Notifications are not available in this cell');
    return this.n;
  }

  @Get('v1/me/notifications')
  @ApiOperation({ summary: 'The caller\'s notifications, newest first, with whether the e-mail and SMS for each were sent (citizens)' })
  @ApiQuery({ name: 'lang', required: false, enum: ['ar', 'fr', 'en'], description: 'Language of the texts; default ar' })
  @ApiQuery({ name: 'limit', required: false, description: '1 to 200; default 50' })
  async mine(@Req() req: IdentifiedRequest, @Query('lang') lang?: string, @Query('limit') limit?: string): Promise<unknown> {
    const id = req.identity!;
    if (id.realm !== 'citizens') throw new ForbiddenException('for citizens');
    try { return await this.notifications.inbox(id.personId, lang, limit === undefined ? 50 : Number(limit) || 50); } catch (e) { rethrow(e); }
  }

  @Post('v1/me/notifications/:id/read')
  @HttpCode(204)
  @ApiOperation({ summary: 'Mark one of the caller\'s notifications as read (citizens)' })
  async read(@Req() req: IdentifiedRequest, @Param('id') notificationId: string): Promise<void> {
    const id = req.identity!;
    if (id.realm !== 'citizens') throw new ForbiddenException('for citizens');
    try { await this.notifications.markRead(id.personId, notificationId); } catch (e) { rethrow(e); }
  }

  @Get('v1/workspace/notifications')
  @ApiOperation({ summary: 'Alerts of the offices the caller supervises: cases past their deadline (supervisors)' })
  @ApiQuery({ name: 'lang', required: false, enum: ['ar', 'fr', 'en'] })
  async office(@Req() req: IdentifiedRequest, @Query('lang') lang?: string): Promise<unknown> {
    const id = req.identity!;
    if (id.realm === 'citizens' || !id.tenantId) throw new ForbiddenException('for an institution\'s staff');
    if (!id.roles.includes('supervisor')) throw new ForbiddenException('for supervisors');
    if (!this.staff) throw new ServiceUnavailableException('Notifications are not available in this cell');
    const m = await this.staff.memberships({ personId: id.personId, tenantId: id.tenantId, tenantAdmin: id.roles.includes('tenant-admin') });
    try {
      return await this.notifications.officeMessages(id.tenantId, m.filter((x) => x.role === 'supervisor').map((x) => x.unitId), lang);
    } catch (e) { rethrow(e); }
  }
}
