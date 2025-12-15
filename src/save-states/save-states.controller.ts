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
  UseGuards,
  Request,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { SaveStatesService, SaveStateMetadata } from './save-states.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

interface SaveStateBody {
  romId: string;
  slotNumber: number;
  name?: string;
  stateData: string; // Base64 encoded
  thumbnail?: string; // Base64 encoded
}

interface RenameBody {
  name: string;
}

@Controller('save-states')
@UseGuards(JwtAuthGuard)
export class SaveStatesController {
  constructor(private readonly saveStatesService: SaveStatesService) {}

  /**
   * Create or update a save state
   */
  @Post()
  async save(
    @Request() req: { user: { id: string } },
    @Body() body: SaveStateBody,
  ): Promise<SaveStateMetadata> {
    const stateData = Buffer.from(body.stateData, 'base64');
    const thumbnail = body.thumbnail
      ? Buffer.from(body.thumbnail, 'base64')
      : undefined;

    return this.saveStatesService.saveState({
      userId: req.user.id,
      romId: body.romId,
      slotNumber: body.slotNumber,
      name: body.name,
      stateData,
      thumbnail,
    });
  }

  /**
   * List all save states for the current user
   */
  @Get()
  async list(
    @Request() req: { user: { id: string } },
    @Query('romId') romId?: string,
  ): Promise<SaveStateMetadata[]> {
    return this.saveStatesService.listStates(req.user.id, romId);
  }

  /**
   * Load a save state by slot
   */
  @Get(':romId/slot/:slotNumber')
  async loadBySlot(
    @Request() req: { user: { id: string } },
    @Param('romId') romId: string,
    @Param('slotNumber') slotNumber: string,
    @Res() res: Response,
  ): Promise<void> {
    const stateData = await this.saveStatesService.loadState(
      req.user.id,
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
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const stateData = await this.saveStatesService.getStateById(
      id,
      req.user.id,
    );

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stateData.byteLength);
    res.send(Buffer.from(stateData));
  }

  /**
   * Get thumbnail for a save state
   */
  @Get(':id/thumbnail')
  async getThumbnail(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const thumbnail = await this.saveStatesService.getThumbnail(
      id,
      req.user.id,
    );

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
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() body: RenameBody,
  ): Promise<{ success: boolean }> {
    await this.saveStatesService.renameState(id, req.user.id, body.name);
    return { success: true };
  }

  /**
   * Delete a save state by ID
   */
  @Delete(':id')
  async deleteById(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
  ): Promise<{ success: boolean }> {
    await this.saveStatesService.deleteState(id, req.user.id);
    return { success: true };
  }

  /**
   * Delete a save state by slot
   */
  @Delete(':romId/slot/:slotNumber')
  async deleteBySlot(
    @Request() req: { user: { id: string } },
    @Param('romId') romId: string,
    @Param('slotNumber') slotNumber: string,
  ): Promise<{ success: boolean }> {
    await this.saveStatesService.deleteStateBySlot(
      req.user.id,
      romId,
      parseInt(slotNumber, 10),
    );
    return { success: true };
  }
}
