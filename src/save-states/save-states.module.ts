import { Module } from '@nestjs/common';
import { SaveStatesController } from './save-states.controller';
import { SaveStatesService } from './save-states.service';
import { PrismaService } from '../prisma/prisma.service';
import { ScheduleModule } from '@nestjs/schedule';

@Module({
  imports: [ScheduleModule.forRoot()],
  controllers: [SaveStatesController],
  providers: [SaveStatesService, PrismaService],
  exports: [SaveStatesService],
})
export class SaveStatesModule {}
