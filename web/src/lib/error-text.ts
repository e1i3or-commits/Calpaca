import { ApiError } from "@/lib/api";

export const ERROR_TEXT: Record<string, string> = {
  slug_taken: "That slug is already taken.",
  schedule_in_use: "Event types still use this schedule.",
  cannot_forward_to_self: "Choose another person for forwarding.",
  write_destination_required: "Choose another booking destination before disconnecting this calendar.",
  calendar_not_writable: "Google does not allow this account to create events on that calendar.",
  event_type_in_use: "This event type has bookings; it can't be deleted.",
  invalid_body: "Some fields are invalid. Check the form.",
  team_not_found: "Team not found.",
  not_active_member: "That person is not an active member of this workspace. Choose someone else.",
  last_team_admin: "Promote another member before removing or demoting the final team admin.",
  form_not_found: "Routing form not found.",
  folder_name_taken: "A folder with that name already exists.",
  folder_not_found: "Folder not found.",
  account_inactive: "This account is not active. Ask a workspace owner to re-enable it.",
  workspace_changed: "Your workspace has changed. Reload the page and try again.",
  host_not_active_member: "A host you added is not an active member of this workspace. Choose someone else.",
  forward_target_not_active: "The person you forward to is not an active member of this workspace. Choose someone else.",
  already_pending: "This email already has a pending invitation.",
  last_owner: "Make someone else an owner first. A workspace needs at least one active owner.",
  account_in_other_workspace: "This email already has a Calpaca account outside this workspace, so it can't be added here. Invite a different email address.",
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return ERROR_TEXT[e.code] ?? `Error: ${e.code}`;
  return "Could not reach the server.";
}
