import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, HttpStatus, Inject, NotFoundException, Param, Patch,
  Post, Put, Query, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IdentityGuard, type IdentifiedRequest, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { AppointmentsError, type Caller } from './appointments.repository';
import { type Appointments, staffActors } from './appointments.service';
import { APPOINTMENTS } from './tokens';

class CalendarDto {
  @ApiProperty({ example: { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' }, description: 'The office\'s name in ar, fr and en' })
  name!: Record<string, string>;
  @ApiProperty({ example: { 1: [['08:30', '12:30'], ['14:00', '16:00']], 2: [['08:30', '12:30']] },
    description: 'Opening hours by ISO day of the week ("1" Monday to "7" Sunday): at most four ranges a day, in order, in the cell\'s time zone' })
  hours!: Record<string, [string, string][]>;
  @ApiProperty({ example: 15, description: 'Length of a slot, 5 to 240 minutes' }) slotMinutes!: number;
  @ApiProperty({ example: 2, description: 'Places per slot (counters), 1 to 100' }) capacity!: number;
  @ApiProperty({ example: 30, description: 'How many days ahead people can book, 1 to 90' }) horizonDays!: number;
  @ApiPropertyOptional({ example: 120, description: 'Notice needed to book or move, 0 to 10080 minutes; default 0' }) minNoticeMinutes?: number;
  @ApiPropertyOptional({ example: 1, description: 'Upcoming appointments one person may hold at the office, 1 to 5; default 1' }) maxPerPerson?: number;
  @ApiPropertyOptional({ example: ['2026-12-24'], description: 'The office\'s own closures (YYYY-MM-DD); the country pack\'s public holidays are added' }) closedDates?: string[];
  @ApiPropertyOptional({ example: true }) active?: boolean;
  @ApiPropertyOptional({ enum: ['in-person', 'remote'], example: 'in-person',
    description: 'in-person (default) or remote: a teleconsultation (P7-F4). Scheduling only: CIVORA holds no video link and no clinical content; how to join comes from the office' })
  mode?: 'in-person' | 'remote';
  @ApiPropertyOptional({ example: 1, description: 'The calendar version the caller read (0 for a new calendar): a changed calendar answers 409' }) expectedVersion?: number;
}
class BookDto {
  @ApiProperty({ description: 'A slot from GET /v1/offices/{officeId}/slots' }) slotId!: string;
  @ApiPropertyOptional({ description: 'One of the citizen\'s open cases handled at this office' }) caseId?: string;
}
class ChangeDto {
  @ApiProperty({ example: 1, description: 'The appointment version the caller read: a changed appointment answers 409' }) expectedVersion!: number;
  @ApiPropertyOptional({ description: 'Move to this slot of the same office' }) slotId?: string;
  @ApiPropertyOptional({ enum: ['attended', 'no-show'], description: 'Staff, once the time has come' }) state?: string;
}

function rethrow(e: unknown): never {
  if (e instanceof AppointmentsError) {
    if (e.kind === 'not-found') throw new NotFoundException(e.message);
    if (e.kind === 'forbidden') throw new ForbiddenException(e.message);
    if (e.kind === 'conflict') throw new HttpException(e.message, HttpStatus.CONFLICT);
    if (e.kind === 'too-many') throw new HttpException(e.message, HttpStatus.TOO_MANY_REQUESTS);
    if (e.kind === 'unavailable') throw new ServiceUnavailableException(e.message);
    throw new BadRequestException(e.message);
  }
  throw e;
}

abstract class AppointmentsBase {
  constructor(@Inject(APPOINTMENTS) private readonly appointments: Appointments | null, @Inject(STAFF_DIRECTORY) private readonly staff: StaffDirectory | null) {}
  protected a(): Appointments {
    if (!this.appointments) throw new ServiceUnavailableException('Appointments are not available in this cell');
    return this.appointments;
  }

  /**
   * The caller from the verified token (ADR-016). A citizen books for themself. Staff act on the offices they work in,
   * read from iam at each request. `staff` needs a case role (officer or supervisor); `calendar` the institution's
   * administrator or a supervisor; `any` lets staff without a role read their office's appointments.
   */
  protected async caller(req: IdentifiedRequest, as: 'citizen' | 'staff' | 'calendar' | 'any'): Promise<Caller> {
    const id = req.identity!;
    if (id.realm === 'citizens') {
      if (as === 'staff' || as === 'calendar') throw new ForbiddenException('this is for an institution\'s staff');
      return { personId: id.personId, tenantId: null, tenantAdmin: false, actors: [], units: [], supervised: [] };
    }
    if (as === 'citizen') throw new ForbiddenException('this is for citizens');
    if (!id.tenantId) throw new ForbiddenException('a staff token carries its tenant');
    const c: Caller = { personId: id.personId, tenantId: id.tenantId, tenantAdmin: id.roles.includes('tenant-admin'), actors: staffActors(id.roles), units: [], supervised: [] };
    if (as === 'staff' && c.actors.length === 0) throw new ForbiddenException('a case role is required (case-handler, officer or supervisor)');
    if (as === 'calendar' && !c.tenantAdmin && !c.actors.includes('supervisor')) throw new ForbiddenException('the institution\'s administrator or a supervisor');
    if (!this.staff) throw new ServiceUnavailableException('Appointments are not available in this cell');
    const m = await this.staff.memberships({ personId: c.personId, tenantId: id.tenantId, tenantAdmin: c.tenantAdmin });
    return { ...c, units: m.map((x) => x.unitId), supervised: m.filter((x) => x.role === 'supervisor').map((x) => x.unitId) };
  }
}

/** Offices taking appointments (public) and their bookable times. */
@ApiTags('appointments')
@Controller()
export class AppointmentOfficesController extends AppointmentsBase {
  @Get('v1/appointment-offices')
  @ApiOperation({ summary: 'Offices taking appointments, with opening hours, slot length, places per slot and booking rules (P6-D4). Public: no personal data' })
  @ApiQuery({ name: 'tenantId', required: false })
  async offices(@Query('tenantId') tenantId?: string): Promise<unknown> {
    try { return await this.a().offices(tenantId); } catch (e) { rethrow(e); }
  }

  @Get('v1/offices/:officeId/slots')
  @UseGuards(IdentityGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Bookable times of an office, with the places left (P6-API3, P6-F7)' })
  @ApiQuery({ name: 'from', required: false, description: 'First local day, YYYY-MM-DD; default today in the cell\'s time zone' })
  @ApiQuery({ name: 'days', required: false, description: '1 to 31; default 7' })
  async slots(@Param('officeId') officeId: string, @Query('from') from?: string, @Query('days') days?: string): Promise<unknown> {
    try { return await this.a().slots(officeId, { from, days }); } catch (e) { rethrow(e); }
  }
}

/** P6-API3: booking, moving and cancelling. */
@ApiTags('appointments')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class AppointmentsController extends AppointmentsBase {
  @Post('v1/appointments')
  @ApiOperation({ summary: 'Book a place at an office, possibly for one of the caller\'s open cases there (citizens; P6-F7). 409 when the time is full' })
  @ApiBody({ type: BookDto })
  async book(@Req() req: IdentifiedRequest, @Body() body: BookDto): Promise<unknown> {
    try { return await this.a().book(await this.caller(req, 'citizen'), body ?? {}); } catch (e) { rethrow(e); }
  }

  @Get('v1/appointments/:id')
  @ApiOperation({ summary: 'An appointment: the applicant, or staff of its office' })
  async get(@Req() req: IdentifiedRequest, @Param('id') id: string): Promise<unknown> {
    try { return await this.a().get(await this.caller(req, 'any'), id); } catch (e) { rethrow(e); }
  }

  @Patch('v1/appointments/:id')
  @ApiOperation({ summary: 'Move an appointment to another time of the same office (the applicant or the office\'s staff), or record attendance (staff)' })
  @ApiBody({ type: ChangeDto })
  async change(@Req() req: IdentifiedRequest, @Param('id') id: string, @Body() body: ChangeDto): Promise<unknown> {
    try { return await this.a().change(await this.caller(req, 'any'), id, body ?? {}); } catch (e) { rethrow(e); }
  }

  @Delete('v1/appointments/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Cancel an appointment: the applicant, or the office\'s staff with a reason. The place is free again' })
  @ApiQuery({ name: 'reason', required: false, enum: ['applicant-request', 'office-unavailable', 'duplicate', 'other'], description: 'Required for staff' })
  async cancel(@Req() req: IdentifiedRequest, @Param('id') id: string, @Query('reason') reason?: string): Promise<void> {
    try { await this.a().cancel(await this.caller(req, 'any'), id, reason); } catch (e) { rethrow(e); }
  }

  @Get('v1/me/appointments')
  @ApiOperation({ summary: 'The caller\'s appointments, the next first (citizens)' })
  async mine(@Req() req: IdentifiedRequest): Promise<unknown> {
    try { return await this.a().mine(await this.caller(req, 'citizen')); } catch (e) { rethrow(e); }
  }
}

/** The office's side: its day, and its calendar. */
@ApiTags('appointments')
@ApiBearerAuth()
@UseGuards(IdentityGuard)
@Controller()
export class WorkspaceAppointmentsController extends AppointmentsBase {
  @Get('v1/workspace/offices/:officeId/appointments')
  @ApiOperation({ summary: 'An office\'s appointments on a day, for its staff' })
  @ApiQuery({ name: 'date', required: false, description: 'Local day, YYYY-MM-DD; default today' })
  async day(@Req() req: IdentifiedRequest, @Param('officeId') officeId: string, @Query('date') date?: string): Promise<unknown> {
    try { return await this.a().officeDay(await this.caller(req, 'any'), officeId, date); } catch (e) { rethrow(e); }
  }

  @Put('v1/workspace/offices/:officeId/calendar')
  @ApiOperation({ summary: 'Set an office\'s calendar: opening hours, slot length, places per slot, horizon, notice, closures (the institution\'s administrator or the office\'s supervisor; P6-DB5)' })
  @ApiBody({ type: CalendarDto })
  async setCalendar(@Req() req: IdentifiedRequest, @Param('officeId') officeId: string, @Body() body: CalendarDto): Promise<unknown> {
    try { return await this.a().setCalendar(await this.caller(req, 'calendar'), officeId, body ?? {}); } catch (e) { rethrow(e); }
  }
}
