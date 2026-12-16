import { z } from "zod";

export const runtimeDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const runtimeIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u);
