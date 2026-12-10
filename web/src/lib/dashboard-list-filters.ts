import type {
  AdminEventType,
  BookingPageRecord,
  DirectoryUser,
  ManagedUser,
  MeetingPoll,
  OneOffOffer,
  RoutingForm,
  Schedule,
  SignupSheet,
  Team,
} from "./api";
import { matchesSearch } from "./list-search";

type FilterOption = { value: string; label: string };

export const BOOKING_STATUS_FILTERS: FilterOption[] = [
  { value: "", label: "All statuses" },
  { value: "confirmed", label: "Confirmed" },
  { value: "cancelled", label: "Cancelled" },
  { value: "no_show", label: "No-show" },
];

export const OPEN_STATUS_FILTERS: FilterOption[] = [
  { value: "", label: "All" },
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
];

export const OFFER_STATUS_FILTERS: FilterOption[] = [
  { value: "", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "booked", label: "Booked" },
  { value: "revoked", label: "Revoked" },
  { value: "expired", label: "Expired" },
];

export const POLL_STATUS_FILTERS: FilterOption[] = [
  { value: "", label: "All" },
  { value: "open", label: "Voting open" },
  { value: "closed", label: "Voting closed" },
  { value: "finalized", label: "Finalized" },
];

export const USER_ROLE_FILTERS: FilterOption[] = [
  { value: "", label: "All roles" },
  { value: "owner", label: "Owner" },
  { value: "admin", label: "Admin" },
  { value: "member", label: "Member" },
];

export const USER_STATUS_FILTERS: FilterOption[] = [
  { value: "", label: "All" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
];

export function matchesSignupSheet(sheet: SignupSheet, search: string, status: string): boolean {
  if (status === "open" && sheet.status !== "open") return false;
  if (status === "closed" && sheet.status === "open") return false;
  return matchesSearch([
    sheet.title,
    sheet.description,
    ...sheet.sessions.flatMap((session) => [
      session.title,
      ...(session.registrations ?? []).flatMap((registration) => [registration.name, registration.email]),
    ]),
  ], search);
}

export function matchesOneOffOffer(offer: OneOffOffer, search: string, status: string): boolean {
  if (status && offer.status !== status) return false;
  return matchesSearch([offer.title, offer.eventTypeTitle, offer.recipientEmail, offer.message], search);
}

export function pollState(poll: MeetingPoll): "open" | "closed" | "finalized" {
  if (poll.status === "finalized") return "finalized";
  return poll.votingOpen ? "open" : "closed";
}

export function matchesMeetingPoll(poll: MeetingPoll, search: string, status: string): boolean {
  if (status && pollState(poll) !== status) return false;
  return matchesSearch([
    poll.title,
    poll.description,
    ...(poll.responses ?? []).flatMap((response) => [response.name, response.email]),
    ...(poll.invites ?? []).map((invite) => invite.email),
  ], search);
}

export function matchesSchedule(schedule: Schedule, people: DirectoryUser[], search: string): boolean {
  const owner = people.find((person) => person.id === schedule.userId);
  return matchesSearch([schedule.name, schedule.timezone, owner?.name, owner?.email], search);
}

export function matchesRoutingForm(form: RoutingForm, teams: Team[], search: string, teamId: string): boolean {
  if (teamId && form.teamId !== teamId) return false;
  const team = teams.find((item) => item.id === form.teamId);
  return matchesSearch([form.title, form.slug, form.description, team?.name], search);
}

export function matchesManagedUser(user: ManagedUser, search: string, role: string, status: string): boolean {
  if (role && user.role !== role) return false;
  if (status && user.status !== status) return false;
  return matchesSearch([user.name, user.email], search);
}

export function matchesBookingPage(page: BookingPageRecord, eventTypes: AdminEventType[], search: string): boolean {
  const titles = eventTypes.filter((eventType) => page.eventTypeIds.includes(eventType.id)).map((eventType) => eventType.title);
  return matchesSearch([page.title, page.slug, page.description, ...titles], search);
}
