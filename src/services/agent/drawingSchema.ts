import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const coord = z.number().min(-50000).max(50000);
const text = z.string().trim().min(1).max(2000);
const common = {
    id, group: id.optional(), x: coord.optional(), y: coord.optional(),
    color: z.enum(['black','grey','light-violet','violet','blue','light-blue','yellow','orange','green','light-green','light-red','red','white']).optional(),
};
export const drawingSchema = z.object({
    ops: z.array(z.discriminatedUnion('type', [
        z.object({
            ...common, type: z.literal('path'),
            d: z.string().trim().max(5000).regex(/^M[0-9aAcChHlLqQsStTvVzZeE.,+\s-]+$/).describe('One SVG path starting with M. Each path becomes one editable pen stroke.'),
            scale: z.number().min(0.05).max(20).optional(), arrow: z.number().min(4).max(100).optional().describe('Arrowhead length'),
            size: z.enum(['s','m','l','xl']).optional(), fill: z.enum(['none','semi','solid','pattern']).optional(),
        }).strict(),
        z.object({
            ...common, type: z.literal('text'), text, px: z.number().min(8).max(180).optional(),
            width: z.number().min(10).max(5000).optional(), align: z.enum(['start','middle','end']).optional(),
        }).strict(),
        z.object({type: z.literal('move'), id, dx: coord, dy: coord}).strict(),
        z.object({type: z.literal('remove'), id}).strict(),
        z.object({type: z.literal('relabel'), id, text}).strict(),
        z.object({type: z.literal('recolor'), id, color: common.color.unwrap()}).strict(),
    ])).min(1).max(900),
}).strict();
