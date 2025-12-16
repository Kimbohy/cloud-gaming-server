import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

// Default expiry time: 30 days of inactivity
const DEFAULT_EXPIRY_DAYS = 30;

export interface SaveStateMetadata {
  id: string;
  slotNumber: number;
  name: string | null;
  romId: string;
  romName?: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  hasThumbnail: boolean;
}

export interface CreateSaveStateDto {
  userId: string;
  romId: string;
  slotNumber: number;
  name?: string;
  stateData: Buffer;
  thumbnail?: Buffer;
}

@Injectable()
export class SaveStatesService {
  private readonly logger = new Logger(SaveStatesService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Create or update a save state
   */
  async saveState(dto: CreateSaveStateDto): Promise<SaveStateMetadata> {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + DEFAULT_EXPIRY_DAYS);

    // Ensure ROM exists to avoid FK violation. If missing, create a placeholder entry.
    await this.prisma.roms.upsert({
      where: { id: dto.romId },
      create: {
        id: dto.romId,
        name: dto.romId,
        console: 'GBA',
        filePath: dto.romId,
      },
      update: {},
    });

    // Convert Buffer to Uint8Array for Prisma
    const stateData = new Uint8Array(dto.stateData);
    const thumbnail = dto.thumbnail ? new Uint8Array(dto.thumbnail) : undefined;

    const saveState = await this.prisma.saveState.upsert({
      where: {
        userId_romId_slotNumber: {
          userId: dto.userId,
          romId: dto.romId,
          slotNumber: dto.slotNumber,
        },
      },
      create: {
        userId: dto.userId,
        romId: dto.romId,
        slotNumber: dto.slotNumber,
        name: dto.name,
        stateData,
        thumbnail,
        expiresAt,
      },
      update: {
        name: dto.name,
        stateData,
        thumbnail,
        lastUsedAt: new Date(),
        expiresAt,
      },
      include: {
        rom: {
          select: { name: true },
        },
      },
    });

    return {
      id: saveState.id,
      slotNumber: saveState.slotNumber,
      name: saveState.name,
      romId: saveState.romId,
      romName: saveState.rom.name,
      createdAt: saveState.createdAt,
      lastUsedAt: saveState.lastUsedAt,
      expiresAt: saveState.expiresAt,
      hasThumbnail: !!saveState.thumbnail,
    };
  }

  /**
   * Load a save state and update lastUsedAt
   */
  async loadState(
    userId: string,
    romId: string,
    slotNumber: number,
  ): Promise<Uint8Array> {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + DEFAULT_EXPIRY_DAYS);

    const saveState = await this.prisma.saveState.findUnique({
      where: {
        userId_romId_slotNumber: {
          userId,
          romId,
          slotNumber,
        },
      },
    });

    if (!saveState) {
      throw new NotFoundException(
        `Save state not found for slot ${slotNumber}`,
      );
    }

    // Update lastUsedAt and extend expiry
    await this.prisma.saveState.update({
      where: { id: saveState.id },
      data: {
        lastUsedAt: new Date(),
        expiresAt,
      },
    });

    return saveState.stateData;
  }

  /**
   * Get save state by ID
   */
  async getStateById(id: string, userId: string): Promise<Uint8Array> {
    const saveState = await this.prisma.saveState.findFirst({
      where: { id, userId },
    });

    if (!saveState) {
      throw new NotFoundException('Save state not found');
    }

    // Update lastUsedAt
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + DEFAULT_EXPIRY_DAYS);

    await this.prisma.saveState.update({
      where: { id },
      data: {
        lastUsedAt: new Date(),
        expiresAt,
      },
    });

    return saveState.stateData;
  }

  /**
   * List all save states for a user
   */
  async listStates(
    userId: string,
    romId?: string,
  ): Promise<SaveStateMetadata[]> {
    const saveStates = await this.prisma.saveState.findMany({
      where: {
        userId,
        ...(romId ? { romId } : {}),
      },
      include: {
        rom: {
          select: { name: true },
        },
      },
      orderBy: [{ romId: 'asc' }, { slotNumber: 'asc' }],
    });

    return saveStates.map((s) => ({
      id: s.id,
      slotNumber: s.slotNumber,
      name: s.name,
      romId: s.romId,
      romName: s.rom.name,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      expiresAt: s.expiresAt,
      hasThumbnail: !!s.thumbnail,
    }));
  }

  /**
   * Get thumbnail for a save state
   */
  async getThumbnail(id: string, userId: string): Promise<Uint8Array | null> {
    const saveState = await this.prisma.saveState.findFirst({
      where: { id, userId },
      select: { thumbnail: true },
    });

    return saveState?.thumbnail ?? null;
  }

  /**
   * Delete a save state
   */
  async deleteState(id: string, userId: string): Promise<void> {
    const saveState = await this.prisma.saveState.findFirst({
      where: { id, userId },
    });

    if (!saveState) {
      throw new NotFoundException('Save state not found');
    }

    await this.prisma.saveState.delete({
      where: { id },
    });
  }

  /**
   * Delete a save state by slot
   */
  async deleteStateBySlot(
    userId: string,
    romId: string,
    slotNumber: number,
  ): Promise<void> {
    await this.prisma.saveState.deleteMany({
      where: { userId, romId, slotNumber },
    });
  }

  /**
   * Rename a save state
   */
  async renameState(id: string, userId: string, name: string): Promise<void> {
    const saveState = await this.prisma.saveState.findFirst({
      where: { id, userId },
    });

    if (!saveState) {
      throw new NotFoundException('Save state not found');
    }

    await this.prisma.saveState.update({
      where: { id },
      data: { name },
    });
  }

  /**
   * Cleanup expired save states (runs daily at midnight)
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async cleanupExpiredStates(): Promise<void> {
    const now = new Date();

    const result = await this.prisma.saveState.deleteMany({
      where: {
        expiresAt: {
          lt: now,
        },
      },
    });

    if (result.count > 0) {
      this.logger.log(`Cleaned up ${result.count} expired save states`);
    }
  }
}
