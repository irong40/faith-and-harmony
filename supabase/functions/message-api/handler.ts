// deno-lint-ignore-file no-explicit-any
import { inboxKey, isMailableAddress, isUuid } from "../_shared/mail.ts";
import { admitSubmission, alertHeld, requestAddress } from "../_shared/rate_limit.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface GetMessagesRequest {
  user_email: string;
}

interface MarkReadRequest {
  message_ids: string[];
}

/**
 * submit-message is public, so it is bounded: input sizes, and how often one inbox, one network
 * address (an IPv6 counts by its /64) and everyone together may call. Only the network address
 * refuses a message. The inbox and overall caps still save the message and hold back the mail.
 */
export const LIMITS = {
  email: 254,
  name: 100,
  subject: 200,
  content: 5000,
  appCode: 50,
  /** calls per window */
  perSender: 5,
  perAddress: 10,
  overall: 60,
  windowSeconds: 3600,
};

export interface MessageApiDeps {
  /** service-role client */
  db: any;
  /** The signed-in user for a bearer token, or null. Used by get-messages and mark-read only. */
  getUser: (token: string) => Promise<{ id: string; email?: string | null } | null>;
  fetcher: typeof fetch;
  supabaseUrl: string;
  serviceKey: string;
}

const APP_CODE = /^[A-Za-z0-9_.-]+$/;

const bearer = (req: Request) => (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");

function reply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders, ...extra },
  });
}

type Checked = { ok: true; value: { conversation_id?: string; customer_email: string; customer_name: string; subject: string; content: string; app_code?: string } } | { ok: false; error: string };

export function checkSubmit(body: any): Checked {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "JSON object required" };
  const { conversation_id, customer_email, customer_name, subject, content, app_code } = body;
  if (typeof customer_email !== "string" || customer_email.length > LIMITS.email || !isMailableAddress(customer_email.trim())) {
    return { ok: false, error: "a valid customer_email is required" };
  }
  if (typeof customer_name !== "string" || !customer_name.trim() || customer_name.length > LIMITS.name) {
    return { ok: false, error: `customer_name is required, at most ${LIMITS.name} characters` };
  }
  if (typeof content !== "string" || !content.trim() || content.length > LIMITS.content) {
    return { ok: false, error: `content is required, at most ${LIMITS.content} characters` };
  }
  if (subject !== undefined && subject !== null && (typeof subject !== "string" || subject.length > LIMITS.subject)) {
    return { ok: false, error: `subject is at most ${LIMITS.subject} characters` };
  }
  if (app_code !== undefined && app_code !== null &&
    (typeof app_code !== "string" || app_code.length > LIMITS.appCode || !APP_CODE.test(app_code))) {
    return { ok: false, error: "app_code is not valid" };
  }
  if (conversation_id !== undefined && conversation_id !== null && !isUuid(conversation_id)) {
    return { ok: false, error: "conversation_id is not valid" };
  }
  return {
    ok: true,
    value: {
      conversation_id: conversation_id ?? undefined,
      customer_email: customer_email.trim(),
      customer_name: customer_name.trim(),
      subject: (subject ?? "").trim() || "New Message",
      content,
      app_code: app_code ?? undefined,
    },
  };
}

function unauthorized(): Response {
  return new Response(
    JSON.stringify({ error: "Authentication required" }),
    { status: 401, headers: { "Content-Type": "application/json", ...corsHeaders } }
  );
}

export async function handleMessageApi(req: Request, deps: MessageApiDeps): Promise<Response> {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabase = deps.db;
    const url = new URL(req.url);
    const action = url.pathname.split("/").pop();

    if (req.method === "POST" && action === "submit-message") {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch (_e) {
        return reply(400, { error: "JSON body required" });
      }
      const checked = checkSubmit(raw);
      if (!checked.ok) return reply(400, { error: checked.error });
      const body = checked.value;

      // Limits first. Only the caller's own network address can be refused, so nobody can use
      // up another person's allowance. When the overall or the per-inbox cap is hit the message
      // is still saved; the mail for it is held and the team is told (see admitSubmission).
      const admit = await admitSubmission(
        supabase,
        "submit-message",
        { address: requestAddress(req), inbox: inboxKey(body.customer_email) },
        { perAddress: LIMITS.perAddress, overall: LIMITS.overall, perSender: LIMITS.perSender, windowSeconds: LIMITS.windowSeconds },
      );
      if (admit.refuse) return reply(429, { error: "Too many messages. Please try again later." }, { "Retry-After": String(LIMITS.windowSeconds) });
      if (admit.unreadable) return reply(503, { error: "Please try again later." });

      let conversationId = body.conversation_id;

      if (conversationId) {
        // A follow-up must come from the customer the conversation belongs to.
        const { data: existing } = await supabase
          .from("conversations")
          .select("id, customer_email")
          .eq("id", conversationId)
          .maybeSingle();
        if (!existing || String(existing.customer_email ?? "").toLowerCase() !== body.customer_email.toLowerCase()) {
          return reply(404, { error: "Conversation not found" });
        }
      } else {
        // No conversation_id: create a new conversation
        // Get app_id from app_code if provided
        let appId = null;
        if (body.app_code) {
          const { data: app } = await supabase
            .from("apps")
            .select("id")
            .eq("code", body.app_code)
            .single();
          appId = app?.id;
        }

        const { data: conversation, error: convError } = await supabase
          .from("conversations")
          .insert({
            customer_email: body.customer_email,
            customer_name: body.customer_name,
            subject: body.subject,
            app_id: appId,
          })
          .select()
          .single();

        if (convError) {
          console.error("Error creating conversation:", convError.code);
          throw convError;
        }

        conversationId = conversation.id;
        console.log("Created new conversation:", conversationId);
      }

      // Insert the message
      const { data: message, error: msgError } = await supabase
        .from("messages")
        .insert({
          conversation_id: conversationId,
          sender_type: "user",
          sender_name: body.customer_name,
          content: body.content,
        })
        .select()
        .single();

      if (msgError) {
        console.error("Error creating message:", msgError.code);
        throw msgError;
      }

      console.log("Message created:", message.id);

      if (admit.heldBy) {
        // Saved, but no mail. Held by the overall cap, the bell is one hourly alert instead of one per message.
        console.warn(`submit-message: held (${admit.heldBy} cap), mail not sent`);
        await alertHeld(supabase, "submit-message", admit.heldBy, "/admin/messages", {
          table: "messages",
          one: "message",
          many: "messages",
          where: ["sender_type", "user"],
        });
      }

      // Create notification for admin. Held for the overall cap: skipped (the hourly alert stands in for it).
      const { error: notifError } = admit.heldBy === "overall" ? { error: null } : await supabase.from("notifications").insert({
        user_email: "info@faithandharmonyllc.com",
        type: "message",
        title: `New message from ${body.customer_name}`,
        body: body.content.substring(0, 100) + (body.content.length > 100 ? "..." : ""),
        link: `/admin/messages?conversation=${conversationId}`,
        // The live trigger mails every notification unless this is false. While mail is held nothing else may mail for
        // this message: the team sees the bell here (inbox cap) or the hourly alert only (overall cap), and the message in the list.
        ...(admit.heldBy ? { send_email: false } : {}),
      });

      if (notifError) {
        console.error("Error creating notification:", notifError.code);
      }

      // Trigger email notification
      if (!admit.heldBy) {
        try {
          const emailResponse = await deps.fetcher(`${deps.supabaseUrl}/functions/v1/send-message-notification`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${deps.serviceKey}`,
            },
            body: JSON.stringify({
              type: "new_user_message",
              conversation_id: conversationId,
              sender_name: body.customer_name,
              sender_email: body.customer_email,
              content: body.content,
              subject: body.subject,
            }),
          });
          console.log("Email notification response:", emailResponse.status);
        } catch (_emailError) {
          console.error("Error sending email notification");
        }
      }

      return reply(200, { success: true, conversation_id: conversationId, message });
    }

    if (req.method === "POST" && action === "get-messages") {
      // Identity comes from the caller's JWT, not the request body (IDOR fix)
      const user = await deps.getUser(bearer(req));
      if (!user?.email) return unauthorized();

      const body: GetMessagesRequest = await req.json();

      // Reject explicit mismatches so a buggy caller fails loudly instead
      // of silently reading the wrong mailbox
      if (
        body.user_email &&
        body.user_email.toLowerCase() !== user.email.toLowerCase()
      ) {
        return new Response(
          JSON.stringify({ error: "user_email does not match authenticated user" }),
          { status: 403, headers: { "Content-Type": "application/json", ...corsHeaders } }
        );
      }

      // Get all conversations for the authenticated user
      const { data: conversations, error: convError } = await supabase
        .from("conversations")
        .select(`
          *,
          messages (*)
        `)
        .eq("customer_email", user.email)
        .order("last_message_at", { ascending: false });

      if (convError) {
        console.error("Error fetching conversations:", convError.code);
        throw convError;
      }

      // Count unread messages
      const { count: unreadCount } = await supabase
        .from("messages")
        .select("*", { count: "exact", head: true })
        .in(
          "conversation_id",
          conversations?.map((c: any) => c.id) || []
        )
        .eq("sender_type", "admin")
        .is("read_at", null);

      return new Response(
        JSON.stringify({ conversations, unread_count: unreadCount || 0 }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } }
      );
    }

    if (req.method === "POST" && action === "mark-read") {
      // Identity comes from the caller's JWT, not the request body (IDOR fix)
      const user = await deps.getUser(bearer(req));
      if (!user?.email) return unauthorized();

      const body: MarkReadRequest = await req.json();
      if (!Array.isArray(body.message_ids) || body.message_ids.length === 0) {
        return new Response(
          JSON.stringify({ error: "message_ids required" }),
          { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } }
        );
      }

      // Only messages inside the authenticated user's own conversations
      // can be marked read — arbitrary message_ids for other users are ignored
      const { data: ownConversations, error: ownConvError } = await supabase
        .from("conversations")
        .select("id")
        .eq("customer_email", user.email);

      if (ownConvError) {
        console.error("Error fetching user conversations:", ownConvError.code);
        throw ownConvError;
      }

      const ownConversationIds = ownConversations?.map((c: any) => c.id) || [];

      const { error } = await supabase
        .from("messages")
        .update({ read_at: new Date().toISOString() })
        .in("id", body.message_ids)
        .in("conversation_id", ownConversationIds);

      if (error) {
        console.error("Error marking messages as read:", error.code);
        throw error;
      }

      return new Response(
        JSON.stringify({ success: true }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } }
      );
    }

    return new Response(
      JSON.stringify({ error: "Unknown action" }),
      { status: 400, headers: { "Content-Type": "application/json", ...corsHeaders } }
    );
  } catch (error: unknown) {
    // The message of a database error can quote the row it refused, so only the kind is logged.
    console.error("Message API error:", error instanceof Error ? error.name : "unknown");
    return new Response(
      JSON.stringify({ error: "Something went wrong" }),
      { status: 500, headers: { "Content-Type": "application/json", ...corsHeaders } }
    );
  }
}
