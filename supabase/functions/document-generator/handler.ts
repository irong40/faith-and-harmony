// deno-lint-ignore-file no-explicit-any
import { corsHeaders } from "../_shared/mail.ts";
import { adminIdOf, requireCaller } from "../_shared/gate.ts";
import type { ServiceDeps } from "../_shared/service.ts";

/**
 * A file name from the caller becomes part of a storage path. Keep letters, digits,
 * dot, dash and underscore only; no path separators, no leading dot, at most 100 characters.
 * An empty result falls back to `fallback`.
 */
export function safeFilename(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.\-]+/, "")
    .replace(/[.\-]+$/, "")
    .slice(0, 100);
  return cleaned || fallback;
}

interface GenerateRequest {
  template_code: string;
  data: Record<string, unknown>;
  filename?: string;
}

export async function handleDocumentGenerator(req: Request, deps: ServiceDeps): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Only the service key or a signed-in admin, for every action. This used to run
  // for anyone: anonymous uploads, and a history that listed every user's documents.
  const caller = await requireCaller(req, deps.authorize);
  if (!caller.ok) return caller.response;
  // The admin's own id, or null for the service key.
  const userId: string | null = adminIdOf(caller.caller);

  try {
    const supabase: any = deps.db;

    const url = new URL(req.url);
    // Action comes from the query string, or from the JSON body for POSTs --
    // supabase.functions.invoke() sends { action, ... } in the body.
    let action = url.searchParams.get("action");
    let parsedBody: Record<string, unknown> | null = null;
    if (req.method === "POST") {
      try {
        parsedBody = await req.json();
      } catch {
        parsedBody = null;
      }
      if (!action && parsedBody && typeof parsedBody.action === "string") {
        action = parsedBody.action;
      }
    }

    // GET /templates - List all active templates
    if (action === "templates" && req.method === "GET") {
      const category = url.searchParams.get("category");
      
      let query = supabase
        .from("document_templates")
        .select("id, code, name, description, category, output_format, schema, is_system")
        .eq("active", true)
        .order("category", { ascending: true })
        .order("name", { ascending: true });

      if (category) {
        query = query.eq("category", category);
      }

      const { data, error } = await query;

      if (error) throw error;

      return new Response(JSON.stringify({ templates: data }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // GET /schema?template=xxx - Get template schema
    if (action === "schema" && req.method === "GET") {
      const templateCode = url.searchParams.get("template");
      if (!templateCode) {
        return new Response(
          JSON.stringify({ error: "template parameter required" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const { data, error } = await supabase
        .from("document_templates")
        .select("code, name, schema, output_format, template_config")
        .eq("code", templateCode)
        .eq("active", true)
        .single();

      if (error || !data) {
        return new Response(
          JSON.stringify({ error: "Template not found" }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      return new Response(JSON.stringify(data), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // POST /generate - Generate a document
    if (action === "generate" && req.method === "POST") {
      const body = (parsedBody ?? {}) as unknown as GenerateRequest;
      const { template_code, data, filename } = body;

      if (!template_code) {
        return new Response(
          JSON.stringify({ error: "template_code required" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Get template
      const { data: template, error: templateError } = await supabase
        .from("document_templates")
        .select("*")
        .eq("code", template_code)
        .eq("active", true)
        .single();

      if (templateError || !template) {
        return new Response(
          JSON.stringify({ error: "Template not found" }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Generate document content based on format
      let fileContent: Uint8Array;
      let contentType: string;
      let fileExtension: string;

      const timestamp = deps.now().toISOString().replace(/[:.]/g, "-");
      const baseFilename = safeFilename(filename, safeFilename(`${template_code}-${timestamp}`, "document"));

      switch (template.output_format) {
        case "pdf":
          fileContent = await generatePDF(template, data);
          contentType = "application/pdf";
          fileExtension = "pdf";
          break;
        case "xlsx":
          fileContent = await generateXLSX(template, data);
          contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
          fileExtension = "xlsx";
          break;
        case "docx":
          fileContent = await generateDOCX(template, data);
          contentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
          fileExtension = "docx";
          break;
        case "csv":
          fileContent = await generateCSV(template, data);
          contentType = "text/csv";
          fileExtension = "csv";
          break;
        default:
          return new Response(
            JSON.stringify({ error: `Unsupported format: ${template.output_format}` }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
      }

      const finalFilename = `${baseFilename}.${fileExtension}`;
      // One folder per run, so a repeat never overwrites an earlier file.
      const filePath = `${userId ?? "service"}/${timestamp}/${finalFilename}`;

      // Upload to storage
      const { error: uploadError } = await supabase.storage
        .from("generated-documents")
        .upload(filePath, fileContent, {
          contentType,
          upsert: false,
        });

      if (uploadError) {
        console.error("Upload error:", uploadError);
        throw new Error(`Failed to upload document: ${uploadError.message}`);
      }

      // Create signed URL for download (valid for 1 hour)
      const { data: signedUrlData, error: signedUrlError } = await supabase.storage
        .from("generated-documents")
        .createSignedUrl(filePath, 3600);

      if (signedUrlError) {
        throw new Error(`Failed to create download URL: ${signedUrlError.message}`);
      }

      // Log the generation
      const { data: logEntry, error: logError } = await supabase
        .from("generated_documents")
        .insert({
          template_id: template.id,
          template_code: template.code,
          user_id: userId,
          file_name: finalFilename,
          file_path: filePath,
          file_size: fileContent.length,
          output_format: template.output_format,
          input_data: data,
          metadata: {
            generated_at: new Date().toISOString(),
            template_version: template.updated_at,
          },
        })
        .select("id")
        .single();

      if (logError) {
        console.error("Log error:", logError);
      }

      console.log(`Document generated: ${finalFilename} (${fileContent.length} bytes)`);

      return new Response(
        JSON.stringify({
          success: true,
          document_id: logEntry?.id,
          filename: finalFilename,
          download_url: signedUrlData.signedUrl,
          format: template.output_format,
          size: fileContent.length,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // GET /history - Get user's generated documents
    if (action === "history" && req.method === "GET") {
      // History is the signed-in admin's own documents. The service key has no
      // "own", so it gets none, never everyone's.
      if (!userId) {
        return new Response(
          JSON.stringify({ error: "history needs a signed-in user" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      const asked = parseInt(url.searchParams.get("limit") || "20");
      const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 100) : 20;

      const query = supabase
        .from("generated_documents")
        .select("id, template_code, file_name, output_format, file_size, created_at, download_count")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(limit);

      const { data, error } = await query;

      if (error) throw error;

      return new Response(JSON.stringify({ documents: data }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // POST /generate-report - Log a report PDF generation (client-side print)
    if (action === "generate-report" && req.method === "POST") {
      const report_id = parsedBody?.report_id as string | undefined;

      if (!report_id) {
        return new Response(
          JSON.stringify({ error: "report_id required" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Fetch the report
      const { data: report, error: reportError } = await supabase
        .from("job_reports")
        .select("*, report_templates(code, name), clients(name, company)")
        .eq("id", report_id)
        .single();

      if (reportError || !report) {
        return new Response(
          JSON.stringify({ error: "Report not found" }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const timestamp = deps.now().toISOString().replace(/[:.]/g, "-");
      const templateCode = report.report_templates?.code || "report";
      const filename = `${templateCode}-${report.title?.replace(/[^a-z0-9]/gi, "-").toLowerCase()}-${timestamp}.pdf`;

      // Log the generation in generated_documents
      const { data: logEntry, error: logError } = await supabase
        .from("generated_documents")
        .insert({
          template_code: templateCode,
          user_id: userId,
          file_name: filename,
          file_path: `reports/${filename}`,
          file_size: null, // client-side PDF, size unknown at server
          output_format: "pdf",
          input_data: { report_id, title: report.title },
          metadata: {
            generated_at: new Date().toISOString(),
            generation_method: "client_print",
            report_status: report.status,
          },
        })
        .select("id")
        .single();

      if (logError) {
        console.error("Log error:", logError);
      }

      // Update the job_report with the generated_document_id
      if (logEntry?.id) {
        await supabase
          .from("job_reports")
          .update({ generated_document_id: logEntry.id })
          .eq("id", report_id);
      }

      return new Response(
        JSON.stringify({
          success: true,
          document_id: logEntry?.id,
          filename,
          generation_method: "client_print",
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ error: "Invalid action. Use: templates, schema, generate, generate-report, or history" }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (error) {
    console.error("Document generator error:", error instanceof Error ? error.message : "unknown");
    return new Response(
      JSON.stringify({ error: "Document generator failed" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
}

// PDF Generation (simplified text-based PDF)
async function generatePDF(template: any, data: Record<string, unknown>): Promise<Uint8Array> {
  const config = template.template_config || {};
  const header = config.header || "Faith and Harmony LLC";
  const footer = config.footer || "";

  // Build content sections
  const lines: string[] = [];
  lines.push(header);
  lines.push("");
  lines.push(`Document: ${template.name}`);
  lines.push(`Generated: ${new Date().toLocaleString()}`);
  lines.push("");
  lines.push("--- Data ---");
  
  for (const [key, value] of Object.entries(data)) {
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  
  if (footer) {
    lines.push("");
    lines.push(footer);
  }

  // Create minimal PDF structure
  const content = lines.join("\n");
  const pdfContent = createMinimalPDF(content);
  return new TextEncoder().encode(pdfContent);
}

function createMinimalPDF(text: string): string {
  const escapedText = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const lines = escapedText.split("\n");
  const textContent = lines.map((line, i) => `BT /F1 12 Tf 50 ${750 - i * 20} Td (${line}) Tj ET`).join("\n");
  
  const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length ${textContent.length} >> stream
${textContent}
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000266 00000 n 
trailer << /Size 6 /Root 1 0 R >>
startxref
${350 + textContent.length}
%%EOF`;
  return pdf;
}

// XLSX Generation (simplified CSV-like structure for now)
async function generateXLSX(template: any, data: Record<string, unknown>): Promise<Uint8Array> {
  // For simplicity, generate CSV content that can be opened in Excel
  // In production, you'd use a proper XLSX library
  const rows: string[] = [];
  
  rows.push("Field,Value");
  rows.push(`Template,${template.name}`);
  rows.push(`Generated,${new Date().toISOString()}`);
  rows.push("");
  
  for (const [key, value] of Object.entries(data)) {
    const safeValue = String(value).replace(/"/g, '""');
    rows.push(`"${key}","${safeValue}"`);
  }

  return new TextEncoder().encode(rows.join("\n"));
}

// DOCX Generation (simplified XML structure)
async function generateDOCX(template: any, data: Record<string, unknown>): Promise<Uint8Array> {
  const config = template.template_config || {};
  
  // Generate simple text document (in production, use proper DOCX library)
  const lines: string[] = [];
  lines.push(template.name);
  lines.push("=".repeat(template.name.length));
  lines.push("");
  lines.push(`Generated: ${new Date().toLocaleString()}`);
  lines.push("");
  
  for (const [key, value] of Object.entries(data)) {
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }

  return new TextEncoder().encode(lines.join("\n"));
}

// CSV Generation
async function generateCSV(template: any, data: Record<string, unknown>): Promise<Uint8Array> {
  const config = template.template_config || {};
  const delimiter = config.delimiter || ",";
  const includeHeaders = config.include_headers !== false;

  const rows: string[] = [];
  
  if (includeHeaders) {
    rows.push(Object.keys(data).join(delimiter));
  }
  
  const values = Object.values(data).map(v => {
    const str = String(v);
    if (str.includes(delimiter) || str.includes('"') || str.includes("\n")) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  });
  rows.push(values.join(delimiter));

  return new TextEncoder().encode(rows.join("\n"));
}
