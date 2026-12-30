// The totals update that a private server runs after the write it counts. See applyDashboardTotalsDelta.

import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { applyTotalsDeltaNow } from "./dashboardTotals";

export const apply = internalMutation({
  args: { userId: v.string(), delta: v.any() },
  handler: async (ctx, { userId, delta }) => {
    await applyTotalsDeltaNow(ctx, userId, delta);
  },
});
