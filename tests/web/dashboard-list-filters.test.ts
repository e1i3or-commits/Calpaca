import { describe, expect, test } from "bun:test";
import type { ManagedUser, MeetingPoll, OneOffOffer, RoutingForm, SignupSheet } from "../../web/src/lib/api";
import { matchesSearch } from "../../web/src/lib/list-search";
import {
  matchesManagedUser,
  matchesMeetingPoll,
  matchesOneOffOffer,
  matchesRoutingForm,
  matchesSignupSheet,
  pollState,
} from "../../web/src/lib/dashboard-list-filters";

describe("matchesSearch", () => {
  test("needs every word somewhere in the fields, ignoring case and blanks", () => {
    expect(matchesSearch(["TourGrid onboarding", null, "Kai"], "kai tourgrid")).toBe(true);
    expect(matchesSearch(["TourGrid onboarding"], "tourgrid demo")).toBe(false);
    expect(matchesSearch([undefined], "   ")).toBe(true);
  });
});

describe("dashboard list filters", () => {
  test("sign-up sheets match registrants and split open from closed", () => {
    const sheet = {
      title: "Training day",
      description: null,
      status: "closed",
      sessions: [{ title: "Morning", registrations: [{ name: "Ada", email: "ada@example.com" }] }],
    } as unknown as SignupSheet;
    expect(matchesSignupSheet(sheet, "ada", "")).toBe(true);
    expect(matchesSignupSheet(sheet, "", "closed")).toBe(true);
    expect(matchesSignupSheet(sheet, "", "open")).toBe(false);
  });

  test("offers match recipient and filter by status", () => {
    const offer = { title: "Reserved", eventTypeTitle: "Kickoff", recipientEmail: "x@example.com", message: null, status: "booked" } as unknown as OneOffOffer;
    expect(matchesOneOffOffer(offer, "kickoff x@example", "booked")).toBe(true);
    expect(matchesOneOffOffer(offer, "", "active")).toBe(false);
  });

  test("polls are open, closed or finalized", () => {
    const poll = { title: "Offsite", description: null, status: "open", votingOpen: false, responses: [{ name: "Bo", votes: [] }] } as unknown as MeetingPoll;
    expect(pollState(poll)).toBe("closed");
    expect(matchesMeetingPoll(poll, "bo", "closed")).toBe(true);
    expect(matchesMeetingPoll({ ...poll, status: "finalized" }, "", "closed")).toBe(false);
  });

  test("routing forms match team name and filter by team", () => {
    const form = { title: "Intake", slug: "intake", description: null, teamId: "t1" } as unknown as RoutingForm;
    const teams = [{ id: "t1", name: "Franchise Success", slug: "fs" }];
    expect(matchesRoutingForm(form, teams, "franchise", "")).toBe(true);
    expect(matchesRoutingForm(form, teams, "", "t2")).toBe(false);
  });

  test("users filter by role and status", () => {
    const user = { name: "Kai", email: "kai@example.com", role: "admin", status: "inactive" } as unknown as ManagedUser;
    expect(matchesManagedUser(user, "kai", "admin", "inactive")).toBe(true);
    expect(matchesManagedUser(user, "", "member", "")).toBe(false);
    expect(matchesManagedUser(user, "", "", "active")).toBe(false);
  });
});
