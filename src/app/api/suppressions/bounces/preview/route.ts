import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { ADMIN_REQUIRED_ERROR, isAdminRole } from "@/lib/roles";
import { isSameOrigin } from "@/lib/same-origin";
import { BOUNCE_FILE_EXTENSION, MAX_BOUNCE_FILES, MAX_BOUNCE_TOTAL_BYTES } from "@/schemas/suppression";
import { previewBounceImport, type BouncePreview } from "@/services/bounce-import-service";
import type { ActionResult } from "@/types/action";

// An API route rather than a Server Action: uploads can reach 10 MB and
// Server Actions cap request bodies at 1 MB. Read-only: parses and previews,
// never saves and never sends email.

const PREVIEW_RATE_LIMIT = { maxAttempts: 30, windowMs: 15 * 60 * 1000 };
// Allowance for multipart boundaries and per-file headers.
const MAX_REQUEST_BYTES = MAX_BOUNCE_TOTAL_BYTES + 512 * 1024;
const SIZE_ERROR = `Upload up to ${MAX_BOUNCE_FILES} .eml files and 10 MB in total.`;

function fail(error: string, status: number) {
  return NextResponse.json<ActionResult<BouncePreview>>({ success: false, error }, { status });
}

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) return fail("This request isn't allowed.", 403);

  const user = await getCurrentUser();
  if (!user) return fail("Your session has expired. Please sign in again.", 401);
  if (!isAdminRole(user.role)) return fail(ADMIN_REQUIRED_ERROR, 403);

  const { allowed } = checkRateLimit(`bounce-preview:${user.id}`, PREVIEW_RATE_LIMIT);
  if (!allowed) return fail("Too many imports in a short time. Please wait a few minutes and try again.", 429);

  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) return fail(SIZE_ERROR, 413);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("The upload couldn't be read. Please try again.", 400);
  }

  const files = form.getAll("files");
  const text = form.get("text");
  const pasted = typeof text === "string" ? text : "";
  if (files.length > MAX_BOUNCE_FILES) return fail(SIZE_ERROR, 413);
  if (!files.every((f): f is File => f instanceof File)) return fail("The upload couldn't be read. Please try again.", 400);
  const badFile = files.find((f) => !f.name.toLowerCase().endsWith(BOUNCE_FILE_EXTENSION));
  if (badFile) return fail(`"${badFile.name.slice(0, 100)}" isn't an .eml file.`, 400);
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0) + Buffer.byteLength(pasted);
  if (totalBytes > MAX_BOUNCE_TOTAL_BYTES) return fail(SIZE_ERROR, 413);

  const messages = [...(await Promise.all(files.map((f) => f.text()))), pasted].filter((m) => m.trim().length > 0);
  if (messages.length === 0) return fail("Upload .eml files or paste a bounce message first.", 400);

  try {
    const preview = await previewBounceImport(user.organizationId, messages);
    return NextResponse.json<ActionResult<BouncePreview>>({ success: true, data: preview });
  } catch (error) {
    console.error("Failed to preview bounce import:", error);
    return fail("The messages couldn't be processed. Please try again.", 500);
  }
}
