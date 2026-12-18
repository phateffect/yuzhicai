import { z } from "zod";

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

export interface DeliverySelection {
  branch?: string;
  newBranch?: string;
  /** Keep the prepared commit and omit Git and mise refresh. Mutually exclusive with branch selection. */
  prepared?: boolean;
}
