import { z } from "zod";

export const AuthUserSchema = z.object({
  sub: z.string().min(1),
  role: z.string().min(1),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  isAdmin: z.boolean(),
});

export type AuthUser = z.infer<typeof AuthUserSchema>;

export const DeviceLoginStartResponseSchema = z.object({
  deviceCode: z.string().min(1),
  userCode: z.string().min(1),
  verificationUri: z.string().url(),
  verificationUriComplete: z.string().url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});

export type DeviceLoginStartResponse = z.infer<typeof DeviceLoginStartResponseSchema>;

export const AuthSessionPayloadSchema = z.object({
  idToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().int(),
  user: AuthUserSchema,
});

export type AuthSessionPayload = z.infer<typeof AuthSessionPayloadSchema>;

export const DeviceLoginPollResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    interval: z.number().int().positive().optional(),
  }),
  z.object({
    status: z.literal("slow_down"),
    interval: z.number().int().positive().optional(),
  }),
  z.object({
    status: z.literal("complete"),
    session: AuthSessionPayloadSchema,
  }),
]);

export type DeviceLoginPollResponse = z.infer<typeof DeviceLoginPollResponseSchema>;
