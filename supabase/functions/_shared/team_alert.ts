// Tells the team something needs a person. A notifications row shows in the CRM bell and is mailed to the team
// address by the existing database trigger. Returns false when the row could not be written.
// Text passed in must hold no customer address, link or key.
// deno-lint-ignore-file no-explicit-any
export const TEAM_ADDRESS = "info@faithandharmonyllc.com";

export async function alertTeam(db: any, a: { title: string; body: string; link?: string }): Promise<boolean> {
  try {
    const { error } = await db.from("notifications").insert({
      user_email: TEAM_ADDRESS,
      type: "system",
      title: a.title.slice(0, 200),
      body: a.body.slice(0, 1000),
      link: a.link ?? "/admin/quotes",
      send_email: true,
    });
    if (error) console.error("team alert not saved:", error.code ?? "error");
    return !error;
  } catch (_e) {
    console.error("team alert not saved: threw");
    return false;
  }
}
