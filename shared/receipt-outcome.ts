import type { Job, Receipt, Run } from "./contracts.ts";

export function receiptOutcome(receipt: Receipt): "completed" | "failed" | "review" {
  if (receipt.gate === "unknown") return "review";
  if (receipt.gate === "fail" || receipt.signal || (receipt.exitCode !== null && receipt.exitCode !== 0)) return "failed";
  return receipt.exitCode === 0 ? "completed" : "review";
}

export function effectiveReceipt(job?: Job): Receipt | undefined {
  return job?.receiptReview?.receipt ?? job?.receipt;
}

export function projectJob(job: Job, run?: Run): Job {
  const review = run?.receiptReviews?.[job.id];
  if (!review) return job;
  return { ...job, status: receiptOutcome(review.receipt), receiptReview: review };
}
