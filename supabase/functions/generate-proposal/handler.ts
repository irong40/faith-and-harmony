import { corsHeaders, json } from "../_shared/mail.ts";
import { requireCaller } from "../_shared/gate.ts";
import type { Authorize } from "../_shared/caller_auth.ts";

export interface ProposalDeps {
  authorize: Authorize;
  fetcher: typeof fetch;
  apiKey: string | undefined;
}

/** Caller text goes into the prompt, so every field is cut to a fixed length. */
export function text(value: unknown, max: number): string {
  if (value === null || value === undefined) return "";
  const s = typeof value === "string" ? value : String(value);
  return s.slice(0, max);
}

export async function handleGenerateProposal(req: Request, deps: ProposalDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "POST only" });
  // Only the service key or a signed-in admin. This used to be an open Anthropic proxy.
  const caller = await requireCaller(req, deps.authorize);
  if (!caller.ok) return caller.response;

  try {
    const { serviceRequest, serviceName } = await req.json();
    const ANTHROPIC_API_KEY = deps.apiKey;

    if (!ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY is not configured");
    }
    if (!serviceRequest || typeof serviceRequest !== "object" || Array.isArray(serviceRequest)) {
      return json(400, { error: "serviceRequest is required" });
    }

    const prompt = `You are a professional business proposal writer for Faith and Harmony LLC, a technology and creative services company. Generate a professional proposal based on the following service request:

Service Type: ${text(serviceName, 200)}
Client Name: ${text(serviceRequest.client_name, 200)}
Company: ${text(serviceRequest.company_name, 200) || "N/A"}
Project Title: ${text(serviceRequest.project_title, 200) || "Untitled Project"}
Project Description: ${text(serviceRequest.project_description, 4000)}
Budget Range: ${text(serviceRequest.budget_range, 200) || "To be determined"}
Timeline: ${serviceRequest.target_start_date ? `Start: ${text(serviceRequest.target_start_date, 40)}` : ""} ${serviceRequest.target_end_date ? `End: ${text(serviceRequest.target_end_date, 40)}` : ""}

Additional Details: ${text(JSON.stringify(serviceRequest.metadata || {}), 2000)}

Generate a JSON response with the following structure:
{
  "title": "Professional proposal title",
  "scope_of_work": "Detailed scope of work paragraph (2-3 paragraphs)",
  "deliverables": [
    { "name": "Deliverable name", "description": "Brief description" }
  ],
  "pricing_items": [
    { "description": "Line item description", "quantity": 1, "unit": "item", "rate": 0 }
  ],
  "terms_and_conditions": "Standard terms including payment terms, revision policy, and timeline expectations"
}

Important:
- Set rate to 0 for pricing items - the admin will set actual prices
- Include 3-6 deliverables based on the service type
- Include 3-5 pricing line items that make sense for the service
- Keep scope of work professional and detailed
- Terms should be fair and professional`;

    // Call Anthropic API directly
    const response = await deps.fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        max_tokens: 4096,
        temperature: 0, // For consistent, deterministic output
        system: "You are a professional proposal writer. Always respond with valid JSON only, no markdown formatting.",
        messages: [
          { role: "user", content: prompt }
        ],
      }),
    });

    if (!response.ok) {
      console.error("Anthropic API error:", response.status);

      if (response.status === 429) {
        return json(429, { error: "Rate limit exceeded. Please try again later." });
      }
      throw new Error(`Anthropic API error: ${response.status}`);
    }

    const data = await response.json();
    const content = data.content?.[0]?.text;

    if (!content) {
      throw new Error("No content returned from AI");
    }

    // Parse the JSON response, handling potential markdown code blocks
    let proposalData;
    try {
      const cleanContent = content.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
      proposalData = JSON.parse(cleanContent);
    } catch (_parseError) {
      console.error("Failed to parse AI response");
      throw new Error("Failed to parse proposal content");
    }

    return new Response(JSON.stringify(proposalData), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Error in generate-proposal:", error instanceof Error ? error.message : "unknown");
    return json(500, { error: error instanceof Error ? error.message : "Unknown error" });
  }
}
