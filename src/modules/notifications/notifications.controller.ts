import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Patch,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { NotificationsService } from './notifications.service';
import { PushService } from './push.service';
import { JwtAuthGuard, OrgGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, CurrentOrg } from '../../common/decorators';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, OrgGuard, RolesGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly service: NotificationsService,
    private readonly push: PushService,
  ) {}

  @Get('push/public-key')
  @ApiOperation({ summary: 'Chave pública VAPID para assinar o push do navegador (null = push desligado no servidor)' })
  pushPublicKey() {
    return { enabled: this.push.isEnabled(), publicKey: this.push.publicKey };
  }

  @Post('push/subscribe')
  @ApiOperation({ summary: 'Registra a inscrição de push deste navegador (PushSubscription.toJSON())' })
  async pushSubscribe(
    @CurrentUser('id') userId: string,
    @Body() body: { endpoint?: string; keys?: { p256dh?: string; auth?: string } },
    @Headers('user-agent') ua?: string,
  ) {
    try {
      return await this.push.subscribe(userId, body, ua);
    } catch (e: any) {
      throw new BadRequestException(e?.message ?? 'Inscrição inválida');
    }
  }

  @Delete('push/subscribe')
  @ApiOperation({ summary: 'Remove a inscrição de push deste navegador' })
  pushUnsubscribe(@CurrentUser('id') userId: string, @Body('endpoint') endpoint: string) {
    return this.push.unsubscribe(userId, String(endpoint ?? ''));
  }

  @Get()
  @ApiOperation({ summary: 'List notifications for current user' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  findAll(
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findByUser(
      userId,
      orgId,
      parseInt(page || '1', 10),
      parseInt(limit || '20', 10),
    );
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Get unread notification count' })
  getUnreadCount(
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
  ) {
    return this.service.getUnreadCount(userId, orgId);
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark notification as read' })
  markRead(@Param('id') id: string) {
    return this.service.markRead(id);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  markAllRead(
    @CurrentUser('id') userId: string,
    @CurrentOrg('id') orgId: string,
  ) {
    return this.service.markAllRead(userId, orgId);
  }
}
