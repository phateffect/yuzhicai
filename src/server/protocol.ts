import { z } from "zod";
import { YuzhicaiError } from "../core/errors.js";

const id = z.string().min(1);
const workspace = z.string().startsWith("/").refine((path) => !path.includes("\0"));

export const deliverySchema = z.object({
  jobId: id, sandboxId: id, project: id, workspace, branch: id, commit: id, snapshotRef: id,
});

export const projectInfoSchema = z.object({
  name: id, enabled: z.boolean(), branch: id.nullable(), workspace, schedule: id.nullable(),
  head: z.object({
    snapshotId: id, snapshotRef: id, commit: id, branch: id.nullable(),
    builtAt: z.iso.datetime(), expiresAt: z.iso.datetime({ offset: true }).nullable(),
    preparedBy: z.enum(["builder", "standalone"]).nullable(),
  }).nullable(),
});

export type DeliveryResult = z.infer<typeof deliverySchema>;
export type ProjectInfo = z.infer<typeof projectInfoSchema>;

export class InvalidRequestError extends YuzhicaiError {
  constructor(message: string) {
    super(message, 2, "Use branch names without leading dashes or ranges. Omit branches for prepared delivery.");
  }
}

const branchName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/@+-]*$/).refine(name => !name.includes(".."));

export const deliverySelectionSchema = z.strictObject({
  branch: branchName.optional(),
  newBranch: branchName.optional(),
  prepared: z.boolean().optional(),
}).refine(value => !value.prepared || !(value.branch || value.newBranch), "Prepared delivery cannot change branches")
  .transform(({ branch, newBranch, prepared }) => ({
    ...(branch ? { branch } : {}),
    ...(newBranch ? { newBranch } : {}),
    ...(prepared !== undefined ? { prepared } : {}),
  }));

export type DeliverySelection = z.output<typeof deliverySelectionSchema>;

export function deliverySelection({ branch, newBranch, prepared }: z.input<typeof deliverySelectionSchema>): DeliverySelection {
  const parsed = deliverySelectionSchema.safeParse({ branch, newBranch, prepared });
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new InvalidRequestError(issue.path.length ? `Invalid ${String(issue.path[0])}` : issue.message);
  }
  return parsed.data;
}
