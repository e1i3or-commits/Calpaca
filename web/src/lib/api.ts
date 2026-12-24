// Typed client for the Hono API. Shapes mirror the Zod contracts in
// src/api/routes/* — this is the same contract the MCP server and embeds
// consume, the booking UI gets no private endpoints.

export type RenderedInstant = {
  utc: string;
  invitee: string; // ISO with offset + [IANA] suffix in the requested zone
};

export type SlotDto = {
  start: RenderedInstant;
  end: RenderedInstant;
  score: number;
  localHourWarning: boolean;
  mutual?: boolean;
  seatsRemaining?: number;
  recommendation?: {
    confidence: "confirmed" | "needs_confirmation" | "unknown" | "stale";
    evidenceCheckedAt?: string;
    reasons: {
      kind: "positive" | "tradeoff" | "warning";
      label: string;
      detail: string;
    }[];
  };
};

export type AvailabilityResponse = {
  curated: SlotDto[];
  all: SlotDto[];
  quorum?: {
    missingHost: { id: string; name: string };
    slots: SlotDto[];
  };
  inviteeCalendar?: { connected: true; expiresAt: string };
};

export type PollChoice = "yes" | "if_needed" | "no";
export type BookingQuestion = {
  id: string;
  label: string;
  type: "text" | "textarea" | "select" | "multiselect" | "phone" | "checkbox";
  required: boolean;
  hidden: boolean;
  options?: string[];
};
export type BookingAnswers = Record<string, string | string[] | boolean>;
export type EventLocation = {
  id: string;
  type: "google_meet" | "phone" | "in_person" | "custom_url";
  label: string;
  address?: string;
  instructions?: string;
  url?: string;
  phoneNumber?: string;
  phoneDirection?: "organizer_calls_invitee" | "invitee_calls_organizer";
  hostOverrides?: Record<string, Partial<Omit<EventLocation, "id" | "type" | "hostOverrides">>>;
};
export type BookingLocation = Omit<EventLocation, "hostOverrides">;
export type MeetingPoll = {
  id: string;
  publicId: string;
  title: string;
  description: string | null;
  timezone: string;
  status: string;
  votingOpen: boolean;
  resultsVisibility: "live" | "after_response" | "aggregates" | "hidden";
  resultsRevealed: boolean;
  deadline: string | null;
  allowResponseEditing: boolean;
  participantLimit: number | null;
  participantLimitReached: boolean;
  reminder24Hours: boolean;
  reminder1Hour: boolean;
  finalizedOptionId: string | null;
  participantCount: number;
  options: {
    id: string;
    start: string;
    end: string;
    yes: number;
    ifNeeded: number;
    no: number;
    rank: number;
  }[];
  responses?: {
    id?: string;
    name: string;
    email?: string;
    finalizationStatus?: "none" | "pending" | "sent" | "failed";
    finalizationSentAt?: string | null;
    finalizationError?: string | null;
    votes: { optionId: string; choice: PollChoice }[];
  }[];
  invites?: {
    id: string;
    email: string;
    invitationSentAt: string | null;
    reminder24SentAt: string | null;
    reminder1SentAt: string | null;
    lastError: string | null;
    responded: boolean;
  }[];
};

export type SignupSheet = {
  id: string;
  publicId: string;
  title: string;
  description: string | null;
  timezone: string;
  status: string;
  rosterVisibility: "hidden" | "counts" | "names";
  maxRegistrationsPerPerson: number;
  questions: { id: string; label: string; required: boolean }[];
  sessions: {
    id: string;
    title: string;
    description: string | null;
    start: string;
    end: string;
    capacity: number;
    registrationCount: number;
    seatsRemaining: number;
    overCapacity: boolean;
    registrations?: {
      id: string;
      name: string;
      email: string;
      answers: Record<string, string>;
      status: string;
      confirmationSentAt: string | null;
      confirmationError: string | null;
      createdAt: string;
    }[];
  }[];
};

export type EventTypeProfile = {
  teamName: string | null;
  hosts: { name: string; title?: string | null; image: string | null }[];
};

export type EventTypeMeta = {
  slug: string;
  title: string;
  description?: string;
  durationMinutes: number;
  selectableDurations?: number[];
  capacity?: number;
  theme: string;
  layout?: "focus" | "split" | "compact";
  logoUrl?: string;
  /** false on plans without white labeling, which show Calpaca attribution.
   * Absent from pre-whitelabel servers, where attribution is not shown. */
  whitelabel?: boolean;
  meetingFormats?: ("phone" | "google_meet")[];
  bookingQuestions?: BookingQuestion[];
  emailVerificationRequired?: boolean;
  guestsEnabled?: boolean;
  locations?: EventLocation[];
  /** absent only from pre-profile servers */
  profile?: EventTypeProfile;
  selectableHosts?: {
    id: string;
    name: string;
    image: string | null;
    role: "required" | "optional";
  }[];
  inviteeCalendarOverlay?: boolean;
};

export type HoldResponse = {
  holdIds: string[];
  expiresAt: string;
};

export type BookingConfirmation = {
  bookingId: string;
  hostUserIds: string[];
  rescheduleToken: string;
  cancelToken: string;
  start: RenderedInstant;
  end: RenderedInstant;
  emailSuggestion?: string;
};

export type CalendarEntry = {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  connected: boolean;
  connectionId: string | null;
  conflictEnabled: boolean;
  isWriteDestination: boolean;
  syncHealthy: boolean | null;
  lastSyncedAt: string | null;
};

export type AnswerIssue = {
  field?: string;
  reason?: string;
  path?: Array<string | number>;
  message?: string;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** field-level detail, present on invalid_answers responses */
    readonly issues?: AnswerIssue[],
    /** state-machine detail, present on illegal_transition responses */
    readonly reason?: string,
  ) {
    super(`${status}: ${code}`);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      issues?: AnswerIssue[];
      reason?: string;
    };
    throw new ApiError(res.status, body.error ?? "unknown_error", body.issues, body.reason);
  }
  return res.json() as Promise<T>;
}

export function getEventTypeMeta(slug: string, workspaceSlug?: string): Promise<EventTypeMeta> {
  const query = workspaceSlug
    ? `?workspaceSlug=${encodeURIComponent(workspaceSlug)}`
    : "";
  return request(`/event-types/${encodeURIComponent(slug)}${query}`);
}

export type PublicBookingPage = {
  name: string;
  slug: string;
  description?: string | null;
  theme?: string;
  logoUrl?: string | null;
  /** false on plans without white labeling, which show Calpaca attribution. */
  whitelabel?: boolean;
  hosts?: {
    name: string;
    title: string | null;
    location: string | null;
    image: string | null;
    timezone: string;
  }[];
  eventTypes: {
    slug: string;
    title: string;
    description: string | null;
    durationMinutes: number;
    selectableDurations: number[];
    theme: string;
    meetingFormats?: ("phone" | "google_meet")[];
  }[];
};

export function getPublicBookingPage(
  workspaceSlug?: string,
  pageSlug?: string,
): Promise<PublicBookingPage> {
  const params = new URLSearchParams();
  if (workspaceSlug) params.set("workspaceSlug", workspaceSlug);
  if (pageSlug) params.set("pageSlug", pageSlug);
  const query = params.size ? `?${params}` : "";
  return request(`/booking-page${query}`);
}

export function getAvailability(args: {
  eventTypeSlug: string;
  start: string;
  end: string;
  inviteeTimezone: string;
  workspaceSlug?: string;
  hosts?: string[];
  optionalHosts?: string[];
  inviteeCalendarToken?: string;
  durationMinutes?: number;
}): Promise<AvailabilityResponse> {
  const params = new URLSearchParams({
    eventTypeSlug: args.eventTypeSlug,
    start: args.start,
    end: args.end,
    inviteeTimezone: args.inviteeTimezone,
  });
  if (args.workspaceSlug) params.set("workspaceSlug", args.workspaceSlug);
  if (args.durationMinutes) params.set("durationMinutes", String(args.durationMinutes));
  for (const host of args.hosts ?? []) params.append("hosts", host);
  if (args.optionalHosts) {
    params.set("overrideHostRoles", "true");
    for (const host of args.optionalHosts) params.append("optionalHosts", host);
  }
  return request(`/availability?${params}`, args.inviteeCalendarToken
    ? { headers: {
        "content-type": "application/json",
        "x-calpaca-invitee-calendar": args.inviteeCalendarToken,
      } }
    : undefined);
}

export function startInviteeCalendarConnection(
  returnPath: string,
  workspaceSlug?: string,
  pollPublicId?: string,
): Promise<{ authorizationUrl: string }> {
  return request("/invitee-calendar/connect", {
    method: "POST",
    body: JSON.stringify({ returnPath, workspaceSlug, pollPublicId }),
  });
}

export function getInviteeCalendarStatus(capability: string): Promise<{
  connected: boolean;
  expiresAt?: string;
}> {
  return request("/invitee-calendar/status", {
    headers: {
      "content-type": "application/json",
      "x-calpaca-invitee-calendar": capability,
    },
  });
}

export function disconnectInviteeCalendar(capability: string): Promise<{ connected: false }> {
  return request("/invitee-calendar/session", {
    method: "DELETE",
    headers: {
      "content-type": "application/json",
      "x-calpaca-invitee-calendar": capability,
    },
  });
}

export function listMeetingPolls(): Promise<{ polls: MeetingPoll[] }> {
  return request("/api/me/polls");
}

export function createMeetingPoll(input: {
  title: string;
  description?: string;
  timezone: string;
  resultsVisibility: "live" | "after_response" | "aggregates" | "hidden";
  deadline?: string;
  allowResponseEditing: boolean;
  participantLimit?: number;
  reminder24Hours: boolean;
  reminder1Hour: boolean;
  inviteeEmails: string[];
  options: { start: string; end: string }[];
}): Promise<MeetingPoll> {
  return request("/api/me/polls", { method: "POST", body: JSON.stringify(input) });
}

export function suggestMeetingPollTimes(input: {
  timezone: string;
  startDate: string;
  endDate: string;
  dailyStart: string;
  dailyEnd: string;
  durationMinutes: number;
  count: number;
}): Promise<{ suggestions: { start: string; end: string }[] }> {
  return request("/api/me/polls/suggestions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function finalizeMeetingPoll(id: string, optionId: string): Promise<MeetingPoll> {
  return request(`/api/me/polls/${id}/finalize`, {
    method: "POST",
    body: JSON.stringify({ optionId }),
  });
}

export function setMeetingPollOpenState(id: string, open: boolean): Promise<MeetingPoll> {
  return request(`/api/me/polls/${id}/state`, {
    method: "POST",
    body: JSON.stringify({ open }),
  });
}

export function resendPollFinalization(
  pollId: string,
  participantId: string,
): Promise<{ status: "pending" }> {
  return request(`/api/me/polls/${pollId}/participants/${participantId}/resend`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function addPollInvitees(pollId: string, emails: string[]): Promise<MeetingPoll> {
  return request(`/api/me/polls/${pollId}/invites`, {
    method: "POST",
    body: JSON.stringify({ emails }),
  });
}

export function removePollInvite(
  pollId: string,
  inviteId: string,
): Promise<{ status: "removed" }> {
  return request(`/api/me/polls/${pollId}/invites/${inviteId}`, {
    method: "DELETE",
  });
}

export function resendPollInvitation(
  pollId: string,
  inviteId: string,
): Promise<{ status: "pending" }> {
  return request(`/api/me/polls/${pollId}/invites/${inviteId}/resend`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function listSignupSheets(): Promise<{ sheets: SignupSheet[] }> {
  return request("/api/me/signup-sheets");
}

export function createSignupSheet(input: {
  title: string;
  description?: string;
  timezone: string;
  maxRegistrationsPerPerson: number;
  questions: { id: string; label: string; required: boolean }[];
  sessions: {
    title: string;
    description?: string;
    start: string;
    end: string;
    capacity: number;
  }[];
}): Promise<SignupSheet> {
  return request("/api/me/signup-sheets", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateSignupSheetAdministration(
  sheetId: string,
  input: {
    status?: "open" | "closed";
    rosterVisibility?: "hidden" | "counts" | "names";
    capacities?: { sessionId: string; capacity: number }[];
  },
): Promise<SignupSheet> {
  return request(`/api/me/signup-sheets/${encodeURIComponent(sheetId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function cancelSignupRegistrationByOrganizer(
  sheetId: string,
  registrationId: string,
): Promise<{ status: "cancelled" }> {
  return request(
    `/api/me/signup-sheets/${encodeURIComponent(sheetId)}/registrations/${encodeURIComponent(registrationId)}`,
    { method: "DELETE" },
  );
}

export function resendSignupConfirmation(
  sheetId: string,
  registrationId: string,
): Promise<{ status: "pending" }> {
  return request(
    `/api/me/signup-sheets/${encodeURIComponent(sheetId)}/registrations/${encodeURIComponent(registrationId)}/resend`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export function getSignupSheet(publicId: string): Promise<SignupSheet> {
  return request(`/signup-sheets/${encodeURIComponent(publicId)}`);
}

export function registerForSignupSheet(
  publicId: string,
  input: {
    sessionIds: string[];
    name: string;
    email: string;
    answers: Record<string, string>;
  },
): Promise<{ registrationIds: string[]; cancelToken: string }> {
  return request(`/signup-sheets/${encodeURIComponent(publicId)}/registrations`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function cancelSignupRegistration(token: string): Promise<{ status: "cancelled" }> {
  return request("/signup-registrations/cancel", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function getPublicMeetingPoll(publicId: string, editToken?: string): Promise<MeetingPoll> {
  const query = editToken ? `?token=${encodeURIComponent(editToken)}` : "";
  return request(`/polls/${encodeURIComponent(publicId)}${query}`);
}

export function getMeetingPollResponse(publicId: string, token: string): Promise<{
  name: string;
  email: string;
  votes: { optionId: string; choice: PollChoice }[];
}> {
  return request(`/polls/${encodeURIComponent(publicId)}/response?token=${encodeURIComponent(token)}`);
}

export function assessMeetingPollCalendar(
  publicId: string,
  capability: string,
): Promise<{
  assessment: { optionId: string; choice: "yes" | "no" }[];
  expiresAt: string;
}> {
  return request(`/polls/${encodeURIComponent(publicId)}/calendar-assessment`, {
    headers: {
      "content-type": "application/json",
      "x-calpaca-invitee-calendar": capability,
    },
  });
}

export function saveMeetingPollVotes(input: {
  publicId: string;
  name: string;
  email: string;
  editToken?: string;
  votes: { optionId: string; choice: PollChoice }[];
}): Promise<{ editToken: string }> {
  const { publicId, ...body } = input;
  return request(`/polls/${encodeURIComponent(publicId)}/votes`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function createHold(args: {
  eventTypeSlug: string;
  workspaceSlug?: string;
  start: string;
  end: string;
  hosts?: string[];
  optionalHosts?: string[];
  offerPublicId?: string;
  proposalPublicId?: string;
}): Promise<HoldResponse> {
  return request("/holds", { method: "POST", body: JSON.stringify(args) });
}

export function confirmBooking(args: {
  eventTypeSlug: string;
  workspaceSlug?: string;
  holdIds: string[];
  invitee: { email: string; name: string; timezone: string; notes?: string };
  routingAnswers?: RoutingAnswers;
  hosts?: string[];
  meetingFormat: "phone" | "google_meet";
  inviteePhone?: string;
  locationId?: string;
  bookingAnswers?: BookingAnswers;
  offerPublicId?: string;
  proposalPublicId?: string;
  emailVerificationToken?: string;
  guests?: string[];
}): Promise<BookingConfirmation> {
  return request("/bookings", { method: "POST", body: JSON.stringify(args) });
}

export function requestBookingEmailVerification(input: {
  eventTypeSlug: string;
  workspaceSlug?: string;
  email: string;
}): Promise<{ challengeId: string; message: string }> {
  return request("/booking-email-verifications/request", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function verifyBookingEmail(input: {
  challengeId: string;
  code: string;
}): Promise<{ verificationToken: string }> {
  return request("/booking-email-verifications/verify", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function suggestTimes(args: {
  eventTypeSlug: string;
  workspaceSlug?: string;
  invitee: { email: string; name: string; timezone: string };
  proposedSlots: { start: string; end: string }[];
  message?: string;
}): Promise<{ suggestionId: string }> {
  const { eventTypeSlug, ...body } = args;
  return request(`/event-types/${encodeURIComponent(eventTypeSlug)}/suggestions`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export type RescheduleContext = {
  bookingId: string;
  eventTypeSlug: string;
  workspaceSlug?: string;
  durationMinutes: number;
  status: string;
  start: RenderedInstant;
  end: RenderedInstant;
  inviteeTimezone: string;
  theme: string;
  layout?: "focus" | "split" | "compact";
};

export function getRescheduleContext(bookingId: string, token: string): Promise<RescheduleContext> {
  return request(`/bookings/${bookingId}/reschedule-context?token=${encodeURIComponent(token)}`);
}

export function rescheduleBooking(args: {
  bookingId: string;
  rescheduleToken: string;
  start: string;
  end: string;
}): Promise<{ bookingId: string; start: RenderedInstant; end: RenderedInstant }> {
  return request(`/bookings/${args.bookingId}/reschedule`, {
    method: "POST",
    body: JSON.stringify({ rescheduleToken: args.rescheduleToken, start: args.start, end: args.end }),
  });
}

export function cancelBooking(args: {
  bookingId: string;
  cancelToken: string;
  reason?: string;
}): Promise<{ bookingId: string; status: string }> {
  return request(`/bookings/${args.bookingId}/cancel`, {
    method: "POST",
    body: JSON.stringify({ cancelToken: args.cancelToken, reason: args.reason }),
  });
}

export function getMyCalendars(): Promise<{ calendars: CalendarEntry[] }> {
  return request("/api/me/calendars");
}

export function connectCalendar(calendarId: string): Promise<{ connection: { id: string; calendarId: string } }> {
  return request("/api/me/calendars/connections", {
    method: "POST",
    body: JSON.stringify({ calendarId }),
  });
}

export function disconnectCalendar(connectionId: string): Promise<{ ok: true }> {
  return request(`/api/me/calendars/connections/${encodeURIComponent(connectionId)}`, {
    method: "DELETE",
  });
}

export function updateCalendarConnection(
  connectionId: string,
  patch: { conflictEnabled?: boolean; isWriteDestination?: true },
): Promise<{ connection: {
  id: string;
  conflictEnabled: boolean;
  isWriteDestination: boolean;
} }> {
  return request(`/api/me/calendars/connections/${encodeURIComponent(connectionId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

// ---- dashboard admin surface (/api/me/*) ----

export type DirectoryUser = {
  id: string;
  name: string;
  email: string;
  timezone: string;
};

export type ScheduleRule = { dow: number; start: string; end: string };
export type ScheduleOverride = {
  startDate: string;
  endDate: string;
  kind: "available" | "unavailable";
  start?: string;
  end?: string;
  forwardToUserId?: string | null;
};

export type Schedule = {
  id: string;
  userId: string;
  name: string;
  timezone: string;
  rules: ScheduleRule[];
  overrides: ScheduleOverride[];
};

export type ScheduleInput = Omit<Schedule, "id" | "userId">;

export type Team = { id: string; name: string; slug: string };

export type TeamMember = { userId: string; name: string; email: string; isAdmin: boolean };

export type AppRole = "owner" | "admin" | "member";
export type ManagedUser = DirectoryUser & {
  role: AppRole;
  status: "active" | "inactive";
  createdAt: string;
};
export type UserInvitation = {
  id: string;
  email: string;
  role: AppRole;
  status: "pending" | "accepted" | "revoked";
  expiresAt: string;
  createdAt: string;
};
export type UserManagementDirectory = {
  actor: { id: string; role: AppRole };
  users: ManagedUser[];
  invitations: UserInvitation[];
};

export type UserProfile = {
  id: string;
  name: string;
  title?: string | null;
  location?: string | null;
  email: string;
  timezone: string;
  image: string | null;
};

export type ApiTokenRecord = {
  id: string;
  name: string;
  prefix: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

export type WorkspaceContext = {
  id: string;
  name: string;
  slug: string;
  plan: "free" | "pro" | "business" | "self_hosted";
  /** What was granted, which outlives a lapsed trial so the UI can name it. */
  grantedPlan?: "free" | "pro" | "business" | "self_hosted";
  trial?: { endsAt: string; expired: boolean; daysRemaining: number } | null;
  role: AppRole;
  entitlements: {
    memberLimit: number | null;
    customDomains: boolean;
    whitelabel: boolean;
    inviteeCalendarOverlay: boolean;
    meetingPolls: boolean;
  };
};

export type WorkspaceDomain = {
  id: string;
  hostname: string;
  status: "pending" | "verified";
  isPrimary: boolean;
  createdAt: string;
};

export function getWorkspace(): Promise<{
  workspace: WorkspaceContext;
  domains: WorkspaceDomain[];
  deploymentMode: "hosted" | "self_hosted";
}> {
  return request("/api/me/workspace");
}

export function updateWorkspace(name: string): Promise<{
  workspace: { id: string; name: string };
}> {
  return request("/api/me/workspace", {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export type WorkspaceSlugCheck = {
  slug: string | null;
  available: boolean;
  reason: "empty" | "too_short" | "too_long" | "invalid_characters" | "reserved" | "taken" | null;
};

export function checkWorkspaceSlug(slug: string): Promise<WorkspaceSlugCheck> {
  return request(`/api/me/workspace/slug-available?slug=${encodeURIComponent(slug)}`);
}

export function claimWorkspaceSlug(slug: string): Promise<{
  workspace: { id: string; name: string; slug: string };
}> {
  return request("/api/me/workspace", {
    method: "PATCH",
    body: JSON.stringify({ slug }),
  });
}

export type OnboardingStepId = "profile" | "calendars" | "link" | "publish";

export type OnboardingState = {
  steps: { id: OnboardingStepId; complete: boolean }[];
  nextStep: OnboardingStepId | null;
  resumeStep: OnboardingStepId;
  required: boolean;
  complete: boolean;
  canComplete: boolean;
  completedAt: string | null;
  workspace: {
    slug: string;
    slugIsPlaceholder: boolean;
    canManage: boolean;
    suggestedSlug: string | null;
  };
  calendars: {
    connectedCount: number;
    blockingCount: number;
    hasWriteDestination: boolean;
  };
  scheduleCount: number;
  eventTypeCount: number;
};

export function getOnboarding(): Promise<OnboardingState> {
  return request("/api/me/onboarding");
}

export function recordOnboardingStep(step: OnboardingStepId): Promise<OnboardingState> {
  return request("/api/me/onboarding/step", {
    method: "PATCH",
    body: JSON.stringify({ step }),
  });
}

export function completeOnboarding(): Promise<OnboardingState> {
  return request("/api/me/onboarding/complete", { method: "POST" });
}

export function addWorkspaceDomain(hostname: string): Promise<{
  domain: WorkspaceDomain & {
    dnsRecord: { type: "TXT"; name: string; value: string };
  };
}> {
  return request("/api/me/workspace/domains", {
    method: "POST",
    body: JSON.stringify({ hostname }),
  });
}

export function removeWorkspaceDomain(id: string): Promise<{ ok: true }> {
  return request(`/api/me/workspace/domains/${id}`, { method: "DELETE" });
}

export function verifyWorkspaceDomain(id: string): Promise<{
  domain: Pick<WorkspaceDomain, "id" | "hostname" | "status" | "isPrimary">;
  provisioning: "provisioned" | "not_configured";
}> {
  return request(`/api/me/workspace/domains/${id}/verify`, { method: "POST" });
}

export function getProfile(): Promise<{ profile: UserProfile }> {
  return request("/api/me/profile");
}

export function updateProfile(input: {
  name: string;
  title: string | null;
  location: string | null;
  timezone: string;
  image: string | null;
}): Promise<{ profile: UserProfile }> {
  return request("/api/me/profile", {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function listApiTokens(): Promise<{ tokens: ApiTokenRecord[] }> {
  return request("/api/me/api-tokens");
}

export function createApiToken(input: {
  name: string;
  expiresAt: string | null;
}): Promise<{ token: string; record: ApiTokenRecord }> {
  return request("/api/me/api-tokens", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revokeApiToken(id: string): Promise<{ ok: true }> {
  return request(`/api/me/api-tokens/${id}`, { method: "DELETE" });
}

export type EventTypeHost = {
  userId: string;
  role: "member" | "required" | "optional";
  weight: number;
};

export type AdminEventType = {
  id: string;
  ownerUserId: string | null;
  teamId: string | null;
  folderId: string | null;
  slug: string;
  title: string;
  description?: string | null;
  durationMinutes: number;
  selectableDurations?: number[];
  capacity: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minimumNoticeMin: number;
  rollingWindowDays: number;
  mode: "solo" | "round_robin" | "group";
  scheduleId: string | null;
  theme: string;
  layout?: "focus" | "split" | "compact";
  logoUrl?: string | null;
  meetingFormats?: ("phone" | "google_meet")[];
  bookingQuestions?: BookingQuestion[];
  emailVerificationRequired?: boolean;
  guestsEnabled?: boolean;
  locations?: EventLocation[];
  /** `active` is false for a host who is no longer an active workspace member. */
  hosts: (EventTypeHost & { name: string; email: string; active?: boolean })[];
};

export type EventTypeInput = Omit<AdminEventType, "id" | "ownerUserId" | "hosts" | "folderId"> & {
  hosts: EventTypeHost[];
  folderId?: string | null;
};

export type PresentationOption = { value: string; label: string };

export function listPresentationOptions(): Promise<{
  themes: PresentationOption[];
  publicThemes: string[];
  layouts: PresentationOption[];
}> {
  return request("/api/me/theme-options");
}

export function listUsers(): Promise<{ users: DirectoryUser[] }> {
  return request("/api/me/users");
}

export function getUserManagement(): Promise<UserManagementDirectory> {
  return request("/api/me/user-management");
}

export function inviteUser(input: { email: string; role: AppRole }): Promise<{
  invitation: UserInvitation;
  delivery: "sent" | "not_configured" | "failed" | "existing_user";
}> {
  return request("/api/me/user-management/invitations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateManagedUser(
  id: string,
  patch: Partial<Pick<ManagedUser, "role" | "status">>,
): Promise<{ user: ManagedUser }> {
  return request(`/api/me/user-management/users/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function revokeUserInvitation(id: string): Promise<{ ok: true }> {
  return request(`/api/me/user-management/invitations/${id}`, { method: "DELETE" });
}

export interface ClosedDaysConfig {
  readonly usHolidays: readonly { key: string; name: string; observed: boolean }[];
  readonly ranges: readonly { id: string; name: string; startDate: string; endDate: string }[];
  readonly canManage: boolean;
}

export function getClosedDays(): Promise<ClosedDaysConfig> {
  return request("/api/me/closed-days");
}

export function setObservedUsHolidays(usHolidays: readonly string[]): Promise<{ ok: true }> {
  return request("/api/me/closed-days/holidays", { method: "PUT", body: JSON.stringify({ usHolidays }) });
}

export function addClosedRange(input: { name: string; startDate: string; endDate: string }): Promise<{ range: ClosedDaysConfig["ranges"][number] }> {
  return request("/api/me/closed-days", { method: "POST", body: JSON.stringify(input) });
}

export async function deleteClosedRange(id: string): Promise<void> {
  const res = await fetch(`/api/me/closed-days/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw new ApiError(res.status, "delete_failed");
}

export function listSchedules(): Promise<{ schedules: Schedule[] }> {
  return request("/api/me/schedules");
}

export function createSchedule(input: ScheduleInput): Promise<Schedule> {
  return request("/api/me/schedules", { method: "POST", body: JSON.stringify(input) });
}

export function updateSchedule(id: string, input: ScheduleInput): Promise<Schedule> {
  return request(`/api/me/schedules/${id}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteSchedule(id: string): Promise<{ ok: true }> {
  return request(`/api/me/schedules/${id}`, { method: "DELETE" });
}

export function listTeams(): Promise<{ teams: Team[] }> {
  return request("/api/me/teams");
}

export function createTeam(input: { name: string; slug: string }): Promise<Team> {
  return request("/api/me/teams", { method: "POST", body: JSON.stringify(input) });
}

export function listTeamMembers(teamId: string): Promise<{ members: TeamMember[] }> {
  return request(`/api/me/teams/${teamId}/members`);
}

export function addTeamMember(teamId: string, userId: string): Promise<{ ok: true }> {
  return request(`/api/me/teams/${teamId}/members`, {
    method: "POST",
    body: JSON.stringify({ userId }),
  });
}

export function removeTeamMember(teamId: string, userId: string): Promise<{ ok: true }> {
  return request(`/api/me/teams/${teamId}/members/${userId}`, { method: "DELETE" });
}

export function updateTeamMemberRole(
  teamId: string,
  userId: string,
  isAdmin: boolean,
): Promise<{ ok: true }> {
  return request(`/api/me/teams/${teamId}/members/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ isAdmin }),
  });
}

export function listEventTypes(): Promise<{ eventTypes: AdminEventType[] }> {
  return request("/api/me/event-types");
}

export function createEventType(input: EventTypeInput): Promise<AdminEventType> {
  return request("/api/me/event-types", { method: "POST", body: JSON.stringify(input) });
}

export function updateEventType(id: string, input: EventTypeInput): Promise<AdminEventType> {
  return request(`/api/me/event-types/${id}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteEventType(id: string): Promise<{ ok: true }> {
  return request(`/api/me/event-types/${id}`, { method: "DELETE" });
}

export type EventTypeFolder = {
  id: string;
  name: string;
  position: number;
};

export function listEventTypeFolders(): Promise<{ folders: EventTypeFolder[] }> {
  return request("/api/me/event-type-folders");
}

export function createEventTypeFolder(name: string): Promise<EventTypeFolder> {
  return request("/api/me/event-type-folders", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function updateEventTypeFolder(
  id: string,
  patch: { name?: string; position?: number },
): Promise<EventTypeFolder> {
  return request(`/api/me/event-type-folders/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

export function deleteEventTypeFolder(id: string): Promise<{ ok: true }> {
  return request(`/api/me/event-type-folders/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function setEventTypeFolder(
  eventTypeId: string,
  folderId: string | null,
): Promise<AdminEventType> {
  return request(`/api/me/event-types/${encodeURIComponent(eventTypeId)}/folder`, {
    method: "PATCH",
    body: JSON.stringify({ folderId }),
  });
}

export type BookingPageRecord = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  theme: string;
  logoUrl: string | null;
  eventTypeIds: string[];
};

export type BookingPageInput = Omit<BookingPageRecord, "id">;

export function listBookingPages(): Promise<{ bookingPages: BookingPageRecord[] }> {
  return request("/api/me/booking-pages");
}

export function createBookingPage(input: BookingPageInput): Promise<BookingPageRecord> {
  return request("/api/me/booking-pages", { method: "POST", body: JSON.stringify(input) });
}

export function updateBookingPage(id: string, input: BookingPageInput): Promise<BookingPageRecord> {
  return request(`/api/me/booking-pages/${id}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteBookingPage(id: string): Promise<{ ok: true }> {
  return request(`/api/me/booking-pages/${id}`, { method: "DELETE" });
}

export type OneOffOffer = {
  id: string;
  publicId: string;
  workspaceSlug: string;
  eventTypeId: string;
  eventTypeSlug: string;
  eventTypeTitle: string;
  title: string;
  message: string | null;
  recipientEmail: string | null;
  slots: { start: string; end: string }[];
  status: "active" | "booked" | "revoked" | "expired";
  expiresAt: string;
  bookingId: string | null;
  createdAt: string;
};

export type OneOffOfferInput = {
  eventTypeId: string;
  title: string;
  message: string | null;
  recipientEmail: string | null;
  slots: { start: string; end: string }[];
  expiresAt: string;
};

export function listOneOffOffers(): Promise<{ offers: OneOffOffer[] }> {
  return request("/api/me/one-off-offers");
}

export function createOneOffOffer(input: OneOffOfferInput): Promise<OneOffOffer> {
  return request("/api/me/one-off-offers", { method: "POST", body: JSON.stringify(input) });
}

export function suggestOneOffOfferTimes(input: {
  eventTypeId: string;
  timezone: string;
  startDate: string;
  endDate: string;
  dailyStart: string;
  dailyEnd: string;
  durationMinutes: number;
  count: number;
}): Promise<{ suggestions: { start: string; end: string }[] }> {
  return request("/api/me/one-off-offers/suggestions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revokeOneOffOffer(id: string): Promise<{ ok: true }> {
  return request(`/api/me/one-off-offers/${id}`, { method: "DELETE" });
}

export type PublicOneOffOffer = Omit<
  OneOffOffer,
  "id" | "eventTypeId" | "bookingId" | "createdAt" | "recipientEmail"
> & {
  recipientRestricted: boolean;
};

export function getOneOffOffer(publicId: string): Promise<PublicOneOffOffer> {
  return request(`/offers/${encodeURIComponent(publicId)}`);
}

export type ProposalStatus =
  | "draft"
  | "awaiting_internal_confirmation"
  | "ready"
  | "awaiting_client"
  | "accepted"
  | "expired"
  | "withdrawn";

export type ProposalOption = {
  id: string;
  start: string;
  end: string;
  hostUserIds: string[];
  recommendation: NonNullable<SlotDto["recommendation"]>;
};

export type Proposal = {
  id: string;
  publicId: string;
  engagementId: string;
  eventTypeId: string;
  title: string;
  message: string | null;
  recipientName: string;
  recipientEmail: string;
  options: ProposalOption[];
  status: ProposalStatus;
  expiresAt: string;
  sentAt: string | null;
  acceptedOptionId: string | null;
  alternativeRequest: string | null;
  bookingId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProposalInput = {
  eventTypeId: string;
  title: string;
  message: string | null;
  recipientName: string;
  recipientEmail: string;
  expiresAt: string;
  options: ProposalOption[];
};

export type PublicProposal = {
  publicId: string;
  status: ProposalStatus;
  title: string;
  message: string | null;
  recipientName: string;
  engagementName: string;
  clientName: string;
  conversationTitle: string;
  purpose: string | null;
  preparationItems: { label: string; required: boolean }[];
  workspaceName: string;
  workspaceSlug: string;
  eventTypeSlug: string;
  options: ProposalOption[];
  participants: { id: string; name: string; role: string }[];
  expiresAt: string;
  acceptedOptionId: string | null;
  bookingId: string | null;
};

export function listEngagementProposals(engagementId: string): Promise<{
  proposals: Proposal[];
  canManage: boolean;
}> {
  return request(`/api/me/engagements/${engagementId}/proposals`);
}

export function createProposal(
  engagementId: string,
  input: ProposalInput,
): Promise<{ proposal: Proposal }> {
  return request(`/api/me/engagements/${engagementId}/proposals`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getProposal(proposalId: string): Promise<{
  proposal: Proposal;
  engagement: { id: string; name: string; clientName: string };
  conversation: {
    title: string;
    purpose: string | null;
    preparationItems: { label: string; required: boolean }[];
  } | null;
  activity: {
    id: string;
    kind: string;
    actorType: string;
    detail: Record<string, unknown>;
    createdAt: string;
  }[];
  canManage: boolean;
}> {
  return request(`/api/me/proposals/${proposalId}`);
}

export function transitionProposal(
  proposalId: string,
  action: "ready" | "draft" | "approve" | "send" | "withdraw",
): Promise<{ proposal: Proposal }> {
  return request(`/api/me/proposals/${proposalId}/${action}`, { method: "POST" });
}

export function getPublicProposal(publicId: string): Promise<PublicProposal> {
  return request(`/api/public/proposals/${encodeURIComponent(publicId)}`);
}

export function requestProposalAlternative(
  publicId: string,
  requestText: string,
): Promise<{ ok: true }> {
  return request(`/api/public/proposals/${encodeURIComponent(publicId)}/request-alternative`, {
    method: "POST",
    body: JSON.stringify({ request: requestText }),
  });
}

export type AvailabilityDiagnostic = {
  available: boolean;
  start: string;
  end: string;
  hosts: {
    userId: string;
    name: string;
    role: "member" | "required" | "optional";
    available: boolean;
    reason:
      | "available"
      | "schedule_missing"
      | "outside_working_hours"
      | "time_off"
      | "calendar_conflict"
      | "minimum_notice"
      | "rolling_window"
      | "buffer_outside_hours"
      | "forwarded_available";
  }[];
};

export function troubleshootAvailability(input: {
  eventTypeId: string;
  start: string;
  durationMinutes: number;
}): Promise<AvailabilityDiagnostic> {
  return request("/api/me/availability-troubleshooter", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ---- organizer bookings ----

export type AdminBooking = {
  id: string;
  eventType: { slug: string; title: string };
  start: RenderedInstant;
  end: RenderedInstant;
  inviteeName: string;
  inviteeEmail: string;
  hostUserIds: string[];
  status: "confirmed" | "cancelled" | "no_show";
  inviteStatus: "none" | "sent" | "delivered" | "failed";
};

export type AdminBookingDetail = AdminBooking & {
  inviteeTimezone: string;
  inviteeNotes: string | null;
  meetingFormat: "phone" | "google_meet" | null;
  inviteePhone: string | null;
  routingAnswers: RoutingAnswers | null;
  bookingAnswers?: BookingAnswers;
  bookingQuestions?: BookingQuestion[];
  bookingLocation?: BookingLocation;
  hasGoogleEvent: boolean;
  events: {
    kind: string;
    payload: unknown;
    createdAt: string;
  }[];
};

export type AssignmentExplanation = {
  winnerUserId: string;
  reason:
    | "only_available_candidate"
    | "lowest_effective_load"
    | "least_recently_booked"
    | "stable_user_id_tiebreak";
  candidates: {
    userId: string;
    bookingCount: number;
    effectiveLoad: number;
    lastBookedAt: string | null;
  }[];
};

export function listAdminBookings(args: {
  filter: "upcoming" | "past";
  status?: AdminBooking["status"];
  search?: string;
  page?: number;
  pageSize?: number;
  timezone: string;
}): Promise<{ bookings: AdminBooking[]; page: number; pageSize: number; total: number }> {
  const params = new URLSearchParams({
    filter: args.filter,
    page: String(args.page ?? 1),
    pageSize: String(args.pageSize ?? 50),
    timezone: args.timezone,
  });
  if (args.status) params.set("status", args.status);
  if (args.search?.trim()) params.set("search", args.search.trim());
  return request(`/api/me/bookings?${params}`);
}

export function getAdminBooking(id: string, timezone: string): Promise<AdminBookingDetail> {
  return request(`/api/me/bookings/${encodeURIComponent(id)}?timezone=${encodeURIComponent(timezone)}`);
}

export function getBookingAssignment(id: string): Promise<{ assignment: AssignmentExplanation }> {
  return request(`/api/me/bookings/${encodeURIComponent(id)}/assignment`);
}

export function markBookingNoShow(id: string): Promise<{ bookingId: string; status: string }> {
  return request(`/api/me/bookings/${encodeURIComponent(id)}/no-show`, {
    method: "POST",
    body: "{}",
  });
}

// ---- routing forms ----

export type RoutingAnswers = Record<string, string | string[]>;

export type RoutingFieldType = "text" | "email" | "select" | "multiselect";

export type RoutingField = {
  key: string;
  label: string;
  type: RoutingFieldType;
  required: boolean;
  options?: string[];
};

export type RoutingCondition =
  | { kind: "always" }
  | { kind: "eq"; field: string; value: string }
  | { kind: "ne"; field: string; value: string }
  | { kind: "contains"; field: string; value: string }
  | { kind: "in"; field: string; values: string[] }
  | { kind: "and"; all: RoutingCondition[] }
  | { kind: "or"; any: RoutingCondition[] }
  | { kind: "not"; not: RoutingCondition };

export type RoutingRule = {
  priority: number;
  condition: RoutingCondition;
  targetEventTypeId: string | null;
  targetHostUserId: string | null;
};

export type RoutingForm = {
  id: string;
  ownerUserId: string | null;
  teamId: string | null;
  slug: string;
  title: string | null;
  description: string | null;
  theme: string;
  fields: RoutingField[];
  rules: (RoutingRule & { id: string })[];
};

export type RoutingFormInput = {
  slug: string;
  teamId: string | null;
  title: string | null;
  description: string | null;
  theme: string;
  fields: RoutingField[];
  rules: RoutingRule[];
};

export type PublicRoutingForm = {
  slug: string;
  title: string | null;
  description: string | null;
  theme: string;
  fields: RoutingField[];
};

export type RoutingEvaluation =
  | { matched: false }
  | { matched: true; eventTypeSlug: string | null; hostUserId: string | null; answers: RoutingAnswers };

export function getRoutingForm(
  slug: string,
  workspaceSlug?: string,
): Promise<PublicRoutingForm> {
  const query = workspaceSlug
    ? `?workspaceSlug=${encodeURIComponent(workspaceSlug)}`
    : "";
  return request(`/routing/${encodeURIComponent(slug)}${query}`);
}

export function evaluateRouting(
  slug: string,
  answers: RoutingAnswers,
  workspaceSlug?: string,
): Promise<RoutingEvaluation> {
  return request("/routing/evaluate", {
    method: "POST",
    body: JSON.stringify({ slug, answers, ...(workspaceSlug ? { workspaceSlug } : {}) }),
  });
}

export function listRoutingForms(): Promise<{ forms: RoutingForm[] }> {
  return request("/api/me/routing-forms");
}

export function createRoutingForm(input: RoutingFormInput): Promise<RoutingForm> {
  return request("/api/me/routing-forms", { method: "POST", body: JSON.stringify(input) });
}

export function updateRoutingForm(id: string, input: RoutingFormInput): Promise<RoutingForm> {
  return request(`/api/me/routing-forms/${id}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteRoutingForm(id: string): Promise<{ ok: true }> {
  return request(`/api/me/routing-forms/${id}`, { method: "DELETE" });
}

export async function signInWithGoogle(callbackURL: string): Promise<string> {
  const { url } = await request<{ url: string }>("/api/auth/sign-in/social", {
    method: "POST",
    body: JSON.stringify({
      provider: "google",
      callbackURL,
      errorCallbackURL: "/sign-in",
    }),
  });
  return url;
}

/** Local development only; the server refuses it unless CALPACA_DEV_LOGIN=1 on localhost. */
export function signInWithDevAccount(email: string, password: string): Promise<unknown> {
  return request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}

export function signOut(): Promise<unknown> {
  return request("/api/auth/sign-out", { method: "POST", body: "{}" });
}

export type AnalyticsReport = {
  outcomes: {
    eventTypeSlug: string;
    month: string;
    status: "confirmed" | "cancelled" | "no_show";
    count: number;
  }[];
  leadTime: {
    eventTypeSlug: string;
    bookingCount: number;
    averageHours: number;
    medianHours: number;
  }[];
  noShowRates: {
    eventTypeSlug: string;
    completedCount: number;
    noShowCount: number;
    noShowRate: number;
  }[];
  roundRobin: {
    eventTypeSlug: string;
    hostName: string;
    hostEmail: string;
    weight: number;
    bookingCount: number;
    bookingShare: number;
    weightShare: number;
  }[];
};

export function getAnalytics(from: string, to: string): Promise<AnalyticsReport> {
  return request(`/api/me/analytics?${new URLSearchParams({ from, to })}`);
}

export type EngagementStatus =
  | "draft"
  | "potential"
  | "active"
  | "paused"
  | "completed"
  | "archived";

export type EngagementSummary = {
  id: string;
  name: string;
  type: "project" | "retainer" | "discovery" | "internal" | "other";
  status: EngagementStatus;
  visibility: "workspace" | "restricted";
  clientId: string;
  clientName: string;
  accountLeadUserId: string;
  accountLeadName: string;
  expectedEndDate: string | null;
  updatedAt: string;
};

export type OnboardingPlan = {
  cadence: "weekly" | "biweekly" | "monthly"; revision: number;
  attendance: { kickoff: {userId: string; role: "required"|"optional"}[]; followup: {userId: string; role: "required"|"optional"}[] };
  kickoffDurationMinutes: number; followupDurationMinutes: number;
  sourceWorkspaceId: string; sourceProjectKey: string; locationKey: string;
  franchiseeId: string; businessUnitId: string; primaryContactId: string; workdriveFolderId: string|null;
  /** Who follow-ups invite; null until a kickoff is booked or a contact is saved. */
  clientContact?: OnboardingClientContact | null;
  schedulingState: "not_published"|"published"|"unavailable";
  kickoffBookingUrl?: string|null;
  followupsEnabled?: boolean;
  kickoffReadiness?: {
    checkedAt: string; calendarSetupReady: boolean; canPublish: false; kickoffBookingUrl: null;
    participants: {userId: string; name: string; required: true; ready: boolean; issues: {code: string; message: string}[]}[];
    organizer: {userId: string; ready: boolean; issues: {code: string; message: string}[]};
    remainingSteps: string[];
  };
};
export type OnboardingClientContact = { name: string; email: string; source: "kickoff" | "manual" | "workspace" };
export function updateOnboardingClientContact(id: string, input: {revision: number; requestId: string; name: string; email: string}): Promise<{kind: "applied"|"reused"|"unchanged"; contact: OnboardingClientContact; updatedBookings?: number}> {
  return request(`/api/me/engagements/${encodeURIComponent(id)}/onboarding-contact`, {method: "PUT", body: JSON.stringify(input)});
}
export function updateOnboardingCadence(id: string, revision: number, cadence: OnboardingPlan["cadence"]) {
  return request(`/api/me/engagements/${encodeURIComponent(id)}/onboarding-cadence`, {method: "PATCH", body: JSON.stringify({revision, cadence})});
}
export type EngagementDetail = EngagementSummary & {
  onboarding?: OnboardingPlan | null;
  createdAt: string;
  canManage: boolean;
  people: { userId: string; name: string; email: string; role: string }[];
  eventTypes: { id: string; title: string; slug: string }[];
  meetings: {
    id: string;
    inviteeName: string;
    startsAt: string;
    status: string;
  }[];
};

export function listEngagements(input: {
  search?: string;
  status?: EngagementStatus;
} = {}): Promise<{ engagements: EngagementSummary[] }> {
  const query = new URLSearchParams();
  if (input.search) query.set("search", input.search);
  if (input.status) query.set("status", input.status);
  const suffix = query.size ? `?${query}` : "";
  return request(`/api/me/engagements${suffix}`);
}

export function getEngagement(id: string): Promise<{ engagement: EngagementDetail }> {
  return request(`/api/me/engagements/${encodeURIComponent(id)}`);
}

export function findSimilarClients(name: string): Promise<{
  clients: { id: string; name: string }[];
}> {
  return request(`/api/me/engagements/clients/similar?name=${encodeURIComponent(name)}`);
}

export function createEngagement(input: {
  clientName: string;
  name: string;
  type: EngagementSummary["type"];
  status: "draft" | "potential" | "active";
  visibility: "workspace" | "restricted";
  accountLeadUserId: string;
  expectedEndDate?: string | null;
  people?: { userId: string; role: string }[];
}): Promise<{ engagement: { id: string } }> {
  return request("/api/me/engagements", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateEngagementStatus(
  id: string,
  status: EngagementStatus,
): Promise<{ engagement: unknown }> {
  return request(`/api/me/engagements/${encodeURIComponent(id)}/status`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  });
}

export type ConversationPlaybook = {
  id: string;
  engagementId: string | null;
  title: string;
  slug: string;
  purpose: string | null;
  clientExplanation: string | null;
  durationMinutes: number;
  selectableDurations: number[];
  participantRoles: { role: string; required: boolean }[];
  preparationItems: { label: string; required: boolean }[];
  outcomeDefinition: string | null;
  status: "draft" | "ready" | "retired";
  scheduleId: string | null;
  hosts: { userId: string; name: string; email: string; role: string }[];
  readiness: {
    ready: boolean;
    issues: ("purpose" | "participants" | "outcome" | "duration" | "schedule" | "hosts")[];
  };
};

export type ConversationPlaybookInput = Pick<
  ConversationPlaybook,
  | "title"
  | "purpose"
  | "clientExplanation"
  | "durationMinutes"
  | "selectableDurations"
  | "participantRoles"
  | "preparationItems"
  | "outcomeDefinition"
  | "status"
>;

export function listEngagementConversations(
  engagementId: string,
): Promise<{ conversations: ConversationPlaybook[] }> {
  return request(`/api/me/engagements/${encodeURIComponent(engagementId)}/conversations`);
}

export function listWorkspacePlaybooks(
  engagementId: string,
): Promise<{ templates: ConversationPlaybook[] }> {
  return request(`/api/me/engagements/${encodeURIComponent(engagementId)}/conversations/templates`);
}

export function listConversationSchedulingOptions(
  engagementId: string,
): Promise<{
  schedules: { id: string; userId: string; name: string; timezone: string }[];
}> {
  return request(
    `/api/me/engagements/${encodeURIComponent(engagementId)}/conversations/scheduling-options`,
  );
}

export function attachConversationPlaybook(
  engagementId: string,
  eventTypeId: string,
): Promise<{ ok: true }> {
  return request(
    `/api/me/engagements/${encodeURIComponent(engagementId)}/conversations/${encodeURIComponent(eventTypeId)}/attach`,
    { method: "POST" },
  );
}

export function createConversationPlaybook(
  engagementId: string,
  input: ConversationPlaybookInput & { hostUserId: string; scheduleId: string | null },
): Promise<{ playbook: ConversationPlaybook }> {
  return request(`/api/me/engagements/${encodeURIComponent(engagementId)}/conversations`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getConversationPlaybook(
  engagementId: string,
  eventTypeId: string,
): Promise<{ playbook: ConversationPlaybook; canManage: boolean }> {
  return request(
    `/api/me/engagements/${encodeURIComponent(engagementId)}/conversations/${encodeURIComponent(eventTypeId)}`,
  );
}

export function updateConversationPlaybook(
  engagementId: string,
  eventTypeId: string,
  input: ConversationPlaybookInput,
): Promise<{ playbook: ConversationPlaybook }> {
  return request(
    `/api/me/engagements/${encodeURIComponent(engagementId)}/conversations/${encodeURIComponent(eventTypeId)}`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
}

export function analyticsCsvUrl(from: string, to: string): string {
  return `/api/me/analytics.csv?${new URLSearchParams({ from, to })}`;
}

export type { FollowupRule, FollowupPreviewInput, FollowupApplyInput, ScheduleSnapshot, SchedulePreview } from "../../../src/core/engagement/followup-schedule";
export function getFollowupSchedule(id: string) {
  return request<import("../../../src/core/engagement/followup-schedule").ScheduleSnapshot>(`/api/me/engagements/${encodeURIComponent(id)}/followup-schedule`);
}
export function previewFollowupSchedule(id: string, input: import("../../../src/core/engagement/followup-schedule").FollowupPreviewInput) {
  return request<{preview: import("../../../src/core/engagement/followup-schedule").SchedulePreview; previewHash: string}>(`/api/me/engagements/${encodeURIComponent(id)}/followup-schedule/preview`, {method:"POST",body:JSON.stringify(input)});
}
export function applyFollowupSchedule(id: string, input: import("../../../src/core/engagement/followup-schedule").FollowupApplyInput) {
  return request<import("../../../src/core/engagement/followup-schedule").ScheduleSnapshot>(`/api/me/engagements/${encodeURIComponent(id)}/followup-schedule/apply`, {method:"POST",body:JSON.stringify(input)});
}

export type OnboardingScheduling = {
  kind:"found";revision:number;checkedAt:string;canPublish:boolean;canEnable:boolean;
  kickoff:{prepared:boolean;published:boolean;available:boolean;kickoffBookingUrl:string|null;issues:string[]};
  followups:{prepared:boolean;enabled:boolean;approvedRevision:number|null;kickoffBookingId:string|null;
    issues:string[];timezone:string|null;previewHash:string;eligibleKickoffs:{id:string;startsAt:string;endsAt:string}[];
    dates:{id:string;startsAt:string;endsAt:string}[]};
};
export function getOnboardingScheduling(id:string) {
  return request<OnboardingScheduling>(`/api/me/engagements/${encodeURIComponent(id)}/onboarding-scheduling`);
}
export function prepareOnboardingCalls(id:string,kind:"kickoff"|"followups") {
  return request(kind==="kickoff"?`/api/automation/franchise-onboarding/${encodeURIComponent(id)}/kickoff`:`/api/automation/followup-reservations/${encodeURIComponent(id)}`,{method:"POST",body:"{}"});
}
export function publishOnboardingKickoff(id:string,input:{revision:number;requestId:string}) {
  return request(`/api/me/engagements/${encodeURIComponent(id)}/onboarding-scheduling/publish-kickoff`,{method:"POST",body:JSON.stringify(input)});
}
export function enableOnboardingFollowups(id:string,input:{revision:number;requestId:string;kickoffBookingId:string;previewHash:string}) {
  return request(`/api/me/engagements/${encodeURIComponent(id)}/onboarding-scheduling/enable-followups`,{method:"POST",body:JSON.stringify(input)});
}

export type FollowupMoveAvailability = { timezone:string; durationMinutes:number; slots:{start:string;end:string}[]; teamBusy:{start:string;end:string}[] };
export function getFollowupMoveAvailability(id:string,occurrenceId:string,date:string) {
  return request<FollowupMoveAvailability>(`/api/me/engagements/${encodeURIComponent(id)}/followup-schedule/occurrences/${encodeURIComponent(occurrenceId)}/availability?${new URLSearchParams({date})}`);
}

export type OneOffMeeting = { eventTypeId:string; title:string; durationMinutes:number; slug:string; bookingId:string|null; startsAt:string|null; status:string|null; inviteStatus:string|null };
export function listOneOffMeetings(id:string) {
  return request<{meetings:OneOffMeeting[]}>(`/api/me/engagements/${encodeURIComponent(id)}/one-off-meetings`);
}
export function createOneOffMeeting(id:string,input:import("../../../src/core/engagement/one-off-meeting").OneOffMeetingInput) {
  return request<{bookingPath:string}>(`/api/me/engagements/${encodeURIComponent(id)}/one-off-meetings`,{method:"POST",body:JSON.stringify(input)});
}
