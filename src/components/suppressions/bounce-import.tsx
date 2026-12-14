"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { FileSearch, ShieldBan, X } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge, type StatusTone } from "@/components/shared/status-badge";
import type { BounceKind } from "@/lib/bounce-parser";
import { BOUNCE_FILE_EXTENSION, MAX_BOUNCE_FILES, MAX_BOUNCE_TOTAL_BYTES } from "@/schemas/suppression";
import type { BouncePreview } from "@/services/bounce-import-service";
import type { ActionResult } from "@/types/action";
import { addBouncedSuppressionsAction } from "@/app/(app)/settings/suppressions/actions";

const PREVIEW_URL = "/api/suppressions/bounces/preview";

const KIND_META: Record<BounceKind, { label: string; tone: StatusTone }> = {
  hard_bounce: { label: "Hard bounce", tone: "destructive" },
  auto_reply: { label: "Auto-reply, not a bounce", tone: "neutral" },
  unknown: { label: "Unknown", tone: "warning" },
};

type SaveResult = { added: number; skippedDuplicates: number; excluded: number };

function validateFiles(files: File[]): string | null {
  if (files.length > MAX_BOUNCE_FILES) return `Choose up to ${MAX_BOUNCE_FILES} files.`;
  const bad = files.find((f) => !f.name.toLowerCase().endsWith(BOUNCE_FILE_EXTENSION));
  if (bad) return `"${bad.name}" isn't an .eml file.`;
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_BOUNCE_TOTAL_BYTES) return "Files must be 10 MB in total or less.";
  return null;
}

export function BounceImport() {
  const router = useRouter();
  const [files, setFiles] = useState<File[]>([]);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<BouncePreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SaveResult | null>(null);
  const [isAnalyzing, startAnalyzing] = useTransition();
  const [isSaving, startSaving] = useTransition();

  const selectable = preview?.rows.filter((r) => !r.alreadySuppressed) ?? [];
  const allSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.email));

  function onFilesChange(event: React.ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(event.target.files ?? []);
    const problem = validateFiles(chosen);
    setError(problem);
    setFiles(problem ? [] : chosen);
    if (problem) setFileInputKey((k) => k + 1);
  }

  function reset() {
    setFiles([]);
    setFileInputKey((k) => k + 1);
    setText("");
    setPreview(null);
    setSelected(new Set());
    setError(null);
  }

  function analyze() {
    setError(null);
    setSaved(null);
    const body = new FormData();
    for (const file of files) body.append("files", file);
    body.append("text", text);
    startAnalyzing(async () => {
      try {
        const response = await fetch(PREVIEW_URL, { method: "POST", body });
        const result = (await response.json()) as ActionResult<BouncePreview>;
        if (!result.success) {
          setError(result.error);
          setPreview(null);
          return;
        }
        setPreview(result.data);
        setSelected(new Set(result.data.rows.filter((r) => r.kind === "hard_bounce" && !r.alreadySuppressed).map((r) => r.email)));
      } catch {
        setError("The messages couldn't be processed. Check your connection and try again.");
      }
    });
  }

  function toggle(email: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(email);
      else next.delete(email);
      return next;
    });
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? new Set(selectable.map((r) => r.email)) : new Set());
  }

  function save() {
    const emails = [...selected];
    startSaving(async () => {
      const result = await addBouncedSuppressionsAction(emails);
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success(`Added ${result.data.added.toLocaleString()} address(es) to the suppression list.`);
      reset();
      setSaved(result.data);
      router.refresh();
    });
  }

  const canAnalyze = (files.length > 0 || text.trim().length > 0) && !isAnalyzing;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Import bounces</CardTitle>
        <CardDescription>
          Some servers accept mail and later send a &ldquo;returned mail&rdquo; or &ldquo;undeliverable&rdquo; message to your inbox. These aren&rsquo;t
          caught automatically. Upload those messages or paste their text to suppress the addresses. You&rsquo;ll review everything before it&rsquo;s saved.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-2">
            <Label htmlFor="bounce-files">Bounce message files (.eml)</Label>
            <Input
              key={fileInputKey}
              id="bounce-files"
              type="file"
              multiple
              accept=".eml,message/rfc822"
              onChange={onFilesChange}
              aria-describedby="bounce-files-help"
            />
            <p id="bounce-files-help" className="text-sm text-muted-foreground">
              {files.length > 0
                ? `${files.length} file(s) selected.`
                : `Up to ${MAX_BOUNCE_FILES} files, 10 MB in total. In most mail apps, drag a message to your desktop to save it as .eml.`}
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="bounce-text">Or paste a bounce message</Label>
            <Textarea
              id="bounce-text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Paste the full text of the returned message here"
              className="h-24 font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button onClick={analyze} disabled={!canAnalyze}>
            <FileSearch />
            {isAnalyzing ? "Reading messages..." : "Find addresses"}
          </Button>
          {(preview || files.length > 0 || text) && (
            <Button variant="ghost" onClick={reset} disabled={isAnalyzing || isSaving}>
              <X />
              Clear
            </Button>
          )}
        </div>

        {error && (
          <Alert variant="destructive">
            <AlertTitle>Couldn&rsquo;t read the messages</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {saved && (
          <Alert>
            <AlertTitle>Suppression list updated</AlertTitle>
            <AlertDescription>
              Added {saved.added.toLocaleString()}. Skipped {saved.skippedDuplicates.toLocaleString()} already suppressed
              {saved.excluded > 0 ? `, ${saved.excluded.toLocaleString()} system or own-domain address(es)` : ""}.
            </AlertDescription>
          </Alert>
        )}

        {preview && (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              Read {preview.messagesRead.toLocaleString()} message(s) and found {preview.rows.length.toLocaleString()} address(es).
              {preview.messagesWithoutAddresses > 0 && ` ${preview.messagesWithoutAddresses.toLocaleString()} message(s) had no recipient address.`}
              {preview.excluded > 0 && ` Ignored ${preview.excluded.toLocaleString()} system or own-domain address(es).`}
              {preview.truncated && " Only the first 5,000 addresses are shown; import the rest separately."}
            </p>

            {preview.rows.length > 0 && (
              <>
                <div className="max-h-96 overflow-auto rounded-lg border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10">
                          <Checkbox
                            checked={allSelected}
                            onCheckedChange={(v) => toggleAll(v === true)}
                            disabled={selectable.length === 0}
                            aria-label="Select all addresses"
                          />
                        </TableHead>
                        <TableHead>Address</TableHead>
                        <TableHead>Detected reason</TableHead>
                        <TableHead>Already suppressed</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {preview.rows.map((row) => (
                        <TableRow key={row.email}>
                          <TableCell>
                            <Checkbox
                              checked={selected.has(row.email)}
                              onCheckedChange={(v) => toggle(row.email, v === true)}
                              disabled={row.alreadySuppressed}
                              aria-label={`Select ${row.email}`}
                            />
                          </TableCell>
                          <TableCell className="font-medium">{row.email}</TableCell>
                          <TableCell>
                            <StatusBadge {...KIND_META[row.kind]} />
                          </TableCell>
                          <TableCell className="text-muted-foreground">{row.alreadySuppressed ? "Yes" : "No"}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="text-sm text-muted-foreground">
                  Hard bounces are selected for you. Auto-replies and unknown addresses usually still work, so only add them if you&rsquo;re sure.
                </p>
                <div>
                  <Button onClick={save} disabled={selected.size === 0 || isSaving}>
                    <ShieldBan />
                    {isSaving ? "Adding..." : `Add selected to suppression list (${selected.size.toLocaleString()})`}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
