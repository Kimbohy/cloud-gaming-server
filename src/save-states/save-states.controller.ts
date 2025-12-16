import {
  Controller,
  Get,
  Post,
  Delete,
  Patch,
  Param,
  Body,
  Query,
  Res,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import type { Response } from 'express';
import { SaveStatesService, SaveStateMetadata } from './save-states.service';

interface SaveStateBody {
  userId: string; // Now required in body
  romId: string;
  slotNumber: number;
  name?: string;
  stateData: string; // Base64 encoded
  thumbnail?: string; // Base64 encoded
}

interface RenameBody {
  name: string;
}

interface ListQuery {
  userId: string; // Required
  romId?: string;
}

@Controller('save-states')
export class SaveStatesController {
  constructor(private readonly saveStatesService: SaveStatesService) {}

  /**
   * Create or update a save state
   */
  @Post()
  async save(@Body() body: SaveStateBody): Promise<SaveStateMetadata> {
    if (!body.userId) {
      throw new BadRequestException('userId is required');
    }
    
    const stateData = Buffer.from(body.stateData, 'base64');
    const thumbnail = body.thumbnail
      ? Buffer.from(body.thumbnail, 'base64')
      : undefined;

    return this.saveStatesService.saveState({
      userId: body.userId,
      romId: body.romId,
      slotNumber: body.slotNumber,
      name: body.name,
      stateData,
      thumbnail,
    });
  }

  /**
   * List all save states for a user
   */
  @Get()
  async list(@Query() query: ListQuery): Promise<SaveStateMetadata[]> {
    if (!query.userId) {
      throw new BadRequestException('userId is required');
    }
    return this.saveStatesService.listStates(query.userId, query.romId);
  }

  /**
   * Load a save state by slot
   */
  @Get(':romId/slot/:slotNumber')
  async loadBySlot(
    @Query('userId') userId: string,
    @Param('romId') romId: string,
    @Param('slotNumber') slotNumber: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!userId) {
      res.status(HttpStatus.BAD_REQUEST).send('userId is required');
      return;
    }
    
    const stateData = await this.saveStatesService.loadState(
      userId,
      romId,
      parseInt(slotNumber, 10),
    );

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stateData.byteLength);
    res.send(Buffer.from(stateData));
  }

  /**
   * Load a save state by ID
   */
  @Get(':id/data')
  async loadById(
    @Query('userId') userId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!userId) {
      res.status(HttpStatus.BAD_REQUEST).send('userId is required');
      return;
    }
    
    const stateData = await this.saveStatesService.getStateById(id, userId);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stateData.byteLength);
    res.send(Buffer.from(stateData));
  }

  /**
   * Get thumbnail for a save state
   */
  @Get(':id/thumbnail')
  async getThumbnail(
    @Query('userId') userId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!userId) {
      res.status(HttpStatus.BAD_REQUEST).send('userId is required');
      return;
    }
    
    const thumbnail = await this.saveStatesService.getThumbnail(id, userId);

    if (!thumbnail) {
      res.status(HttpStatus.NOT_FOUND).send();
      return;
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', thumbnail.byteLength);
    res.send(Buffer.from(thumbnail));
  }

  /**
   * Rename a save state
   */
  @Patch(':id')
  async rename(
    @Param('id') id: string,
    @Body() body: RenameBody & { userId: string },
  ): Promise<{ success: boolean }> {
    if (!body.userId) {
      throw new BadRequestException('userId is required');
    }
    await this.saveStatesService.renameState(id, body.userId, body.name);
    return { success: true };
  }

  /**
   * Delete a save state by ID
   */
  @Delete(':id')
  async deleteById(
    @Query('userId') userId: string,
    @Param('id') id: string,
  ): Promise<{ success: boolean }> {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }
    await this.saveStatesService.deleteState(id, userId);
    return { success: true };
  }

  /**
   * Delete a save state by slot
   */
  @Delete(':romId/slot/:slotNumber')
  async deleteBySlot(
    @Query('userId') userId: string,
    @Param('romId') romId: string,
    @Param('slotNumber') slotNumber: string,
  ): Promise<{ success: boolean }> {
    if (!userId) {
      throw new BadRequestException('userId is required');
    }
    await this.saveStatesService.deleteStateBySlot(
      userId,
      romId,
      parseInt(slotNumber, 10),
    );
    return { success: true };
  }
}
