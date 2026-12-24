import {reconcileCalendarBookingTimes} from "../../src/db/calendar-booking-reconciliation";
import {claimMeetingNotes,readClaimedMeeting,finishMeetingNotes,meetingNotesHealth} from "../../src/db/meeting-notes-queue";
import { runFollowupReservationBatch } from "../../src/jobs/followup-reservations";
import { FOLLOWUP_SCHEDULER_NAME } from "../../src/db/followup-automation-state";
import { queueKickoffReminder, claimKickoffDelivery, recordKickoffReceipt, kickoffDeliveryReport } from "../../src/db/kickoff-delivery-repo";
import {describe,expect,test} from "bun:test";
import {Pool} from "pg";
import {drizzle} from "drizzle-orm/node-postgres";
import {migrate} from "drizzle-orm/node-postgres/migrator";
import {eq,sql} from "drizzle-orm";
import {Temporal} from "@js-temporal/polyfill";
import * as s from "../../src/db/schema";
import {franchiseOnboardingInput} from "../../src/core/engagement/franchise-onboarding";
import {provisionFranchiseOnboarding} from "../../src/db/franchise-onboarding-repo";
import {prepareOnboardingKickoff} from "../../src/db/prepare-kickoff-repo";
import {getFollowupMoveAvailability,applyFollowupSchedule,getFollowupSchedule,previewFollowupSchedule} from "../../src/db/followup-schedule-repo";
import {getFollowupReservations,prepareOnboardingFollowups,reserveOnboardingFollowup} from "../../src/db/followup-reservation-repo";
import {appendEvent,getInviteContext,rebuildProjection} from "../../src/db/booking-repo";
import {updateEngagementStatus} from "../../src/db/engagement-repo";
import {kickoffPubliclyAvailable} from "../../src/db/kickoff-context";
import {createHold} from "../../src/db/holds-repo";
import {runKickoffDeliveryBatch,type KickoffDeliveryDeps} from "../../src/jobs/kickoff-delivery";
import {buildMail} from "../../src/jobs/invite-email";
import {updateOnboardingClientContact,syncWorkspaceClientContact} from "../../src/db/onboarding-contact-repo";
import {resolveClientContact} from "../../src/db/onboarding-contact-state";
import {listEndedFollowups,listEndedFollowupsPage} from "../../src/db/onboarding-meetings-repo";
import {getEngagementSeries,listEngagementSeries} from "../../src/db/engagement-series-repo";
import {updateManagedUser} from "../../src/db/user-management-repo";
import {overlap,type Db} from "./overlap";
import {createWebhook,createWebhookDelivery,getEventWorkspaceId,getWebhook,listWebhookDeliveries,recordWebhookDeliveryAttempt} from "../../src/db/webhook-repo";
import {deliverWebhook} from "../../src/jobs/webhook-delivery";
async function fixture() {
 const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL}),db=drizzle(pool,{schema:s});
 await migrate(db,{migrationsFolder:"drizzle"});await db.execute(sql`truncate table ${s.users}, ${s.workspaces} restart identity cascade`);await db.delete(s.kickoffDeliveryWorker);
 const people=await db.insert(s.users).values(Array.from({length:6},(_,i)=>({name:`Person ${i}`,email:`followup-reserve-${i}@example.invalid`}))).returning();
 const [workspace]=await db.insert(s.workspaces).values({name:"Follow-up reservations",slug:"followup-reservation-test",usHolidays:[]}).returning();
 const ws=workspace!.id,ids=people.map(p=>p.id),actor={userId:ids[0]!,workspaceRole:"admin" as const};
 await db.insert(s.workspaceMembers).values(ids.map(userId=>({userId,workspaceId:ws,role:"member" as const})));
 const provision=await provisionFranchiseOnboarding(ws,actor,franchiseOnboardingInput.parse({sourceWorkspaceId:crypto.randomUUID(),sourceProjectKey:"reserve",locationKey:crypto.randomUUID(),franchiseeId:"5854883000000000001",businessUnitId:"5854883000000000002",primaryContactId:"5854883000000000003",clientName:"Reservation Client",locationName:"Sample City",franchiseSuccessUserIds:ids.slice(2),kaiUserId:ids[0],andrewUserId:ids[1],accountLeadUserId:ids[2],organizerUserId:ids[0]}),db);
 if(provision.kind!=="created")throw new Error("fixture provision");const id=provision.onboarding.engagementId;
 const day=Temporal.Now.plainDateISO("UTC").add({days:2}).toString();
 const input={revision:1,command:{action:"configure" as const,rule:{cadence:"biweekly" as const,anchorDate:day,localTime:"10:00",timezone:"UTC",monthlyMode:"day_of_month" as const,count:3}}};
 const preview=await previewFollowupSchedule(ws,actor,id,input,db);if(preview.kind!=="previewed")throw new Error("fixture preview");
 const applied=await applyFollowupSchedule(ws,actor,id,{...input,previewHash:preview.previewHash,requestId:crypto.randomUUID()},db);if(applied.kind!=="applied"||!applied.schedule)throw new Error("fixture schedule");
 const occurrence=applied.schedule.occurrences[0]!;
 const kickoff=await prepareOnboardingKickoff(ws,actor,id,db);if(kickoff.kind!=="created")throw new Error("fixture kickoff");
 const prepared=await prepareOnboardingFollowups(ws,actor,id,db);if(prepared.kind!=="created")throw new Error("fixture followup");
 // Synthetic source receipt and private activation fixture only. No provider
 // calls, real invitations, or production publication occur in this test.
 const [source]=await db.insert(s.bookings).values({workspaceId:ws,eventTypeId:kickoff.eventTypeId,startsAt:new Date(Date.now()-3600000),endsAt:new Date(Date.now()-900000),hostUserIds:ids,inviteeName:"Franchisee",inviteeEmail:"owner@example.invalid",inviteeTimezone:"UTC",status:"confirmed",inviteStatus:"delivered",cancelToken:crypto.randomUUID(),rescheduleToken:crypto.randomUUID()}).returning();
 await db.update(s.onboardingFollowups).set({enabledAt:new Date(),approvedRevision:2,kickoffBookingId:source!.id});
 await db.update(s.eventTypes).set({playbookStatus:"ready",minimumNoticeMin:0});await db.update(s.engagements).set({status:"active"});
 // Optional leadership has no scheduling setup. Only FS supplies availability.
 await db.insert(s.schedules).values(ids.slice(2).map(userId=>({userId,timezone:"UTC",rules:Array.from({length:7},(_,i)=>({dow:i+1,start:"08:00",end:"18:00"}))})));
 const calendars=await db.insert(s.calendarConnections).values(ids.slice(2).map(userId=>({userId,externalCalendarId:`test-${userId}`,isWriteDestination:userId===ids[2],lastSyncedAt:new Date(),fullSyncedAt:new Date()}))).returning();
 const reserve=()=>reserveOnboardingFollowup(ws,actor,id,occurrence.id,2,db);
 return {pool,db,ws,id,ids,actor,occurrence,eventTypeId:prepared.eventTypeId,source:source!,calendars,reserve};
}
async function reviewed(f:Awaited<ReturnType<typeof fixture>>,command:import("../../src/core/engagement/followup-schedule").FollowupPreviewInput["command"]) {
 const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(state.kind!=="found")throw new Error("missing schedule");
 const input={revision:state.revision,command},preview=await previewFollowupSchedule(f.ws,f.actor,f.id,input,f.db);
 if(preview.kind!=="previewed")throw new Error(JSON.stringify(preview));
 return {...input,previewHash:preview.previewHash,requestId:crypto.randomUUID()};
}
async function deliverAll(f:Awaited<ReturnType<typeof fixture>>) {
 await runKickoffDeliveryBatch(dependencies(),f.db);
 for(const row of await f.db.select().from(s.kickoffDeliveries))if(row.status==="awaiting_delivery") {
  for(const person of row.recipients)await recordKickoffReceipt({deliveryId:row.id,messageId:row.messageId,providerEventId:crypto.randomUUID(),recipient:person.email,status:"delivered"},f.db);
 }
}
const dependencies=(mail:()=>void=()=>{}):KickoffDeliveryDeps=>({configurationIssue:()=>null,credentials:async()=>({calendarId:"primary",accessToken:"synthetic"}),calendar:async()=>{},mail:async message=>{mail();return {accepted:[message.to,...message.cc??[]],rejected:[]};}});
describe.skipIf(!process.env.TEST_DATABASE_URL)("follow-up reservations",()=>{
 test("move availability ignores optional calendars, excludes itself and respects required conflicts",async()=>{
  const f=await fixture();try {
   const booked=await f.reserve();expect(booked.kind).toBe("reserved");
   if(booked.kind!=="reserved")throw new Error("booking missing");
   const date=f.occurrence.startsAt.slice(0,10);
   const query=()=>getFollowupMoveAvailability(f.ws,f.actor,f.id,f.occurrence.id,date,f.db);
   const startsAt=new Date(`${date}T11:00:00Z`),endsAt=new Date(`${date}T11:45:00Z`);
   const [optional]=await f.db.insert(s.calendarConnections).values({userId:f.ids[0]!,externalCalendarId:"optional-conflict",lastSyncedAt:new Date(),fullSyncedAt:new Date()}).returning();
   await f.db.insert(s.calendarBusyCache).values({connectionId:optional!.id,startsAt,endsAt});
   const available=await query();expect(available.kind).toBe("available");
   if(available.kind!=="available")throw new Error("availability missing");
   expect(available.slots.some(slot=>new Date(slot.start).getTime()===startsAt.getTime())).toBe(true);
   expect(available.slots.some(slot=>new Date(slot.start).getTime()===new Date(f.occurrence.startsAt).getTime())).toBe(true);
   const move=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date,time:"11:00"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,move,f.db)).kind).toBe("applied");
   const staleMove=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date,time:"12:00"});
   await f.db.insert(s.calendarBusyCache).values({connectionId:f.calendars[0]!.id,startsAt:new Date(`${date}T12:00:00Z`),endsAt:new Date(`${date}T12:45:00Z`)});
   const blocked=await query();expect(blocked.kind).toBe("available");
   if(blocked.kind!=="available")throw new Error("availability missing");
   expect(blocked.slots.some(slot=>slot.start===`${date}T12:00:00Z`)).toBe(false);
   expect(blocked.teamBusy.some(block=>block.start===`${date}T12:00:00Z`&&block.end===`${date}T12:45:00Z`)).toBe(true);
   expect(blocked.teamBusy.some(block=>block.start===startsAt.toISOString().replace(".000",""))).toBe(false);
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,staleMove,f.db)).kind).toBe("calendar_reconciliation_blocked");
   expect((await getFollowupMoveAvailability(crypto.randomUUID(),f.actor,f.id,f.occurrence.id,date,f.db)).kind).toBe("not_found");
   expect((await getFollowupMoveAvailability(f.ws,f.actor,f.id,crypto.randomUUID(),date,f.db)).kind).toBe("not_found");
  }finally{await f.pool.end();}
 });
 test("concurrent replay creates one booking with four reserved hosts and six invitation roles",async()=>{
  const f=await fixture();try {
   const results=await Promise.all([f.reserve(),f.reserve()]);expect(results.map(row=>row.kind).sort()).toEqual(["reserved","reused"]);
   const row=results.find(row=>row.kind==="reserved");if(row?.kind!=="reserved")throw new Error(JSON.stringify(results));
   expect((await f.db.select().from(s.bookings))).toHaveLength(2);
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,row.bookingId));expect(booking?.hostUserIds[0]).toBe(f.ids[2]);expect(booking?.hostUserIds.slice().sort()).toEqual(f.ids.slice(2).sort());
   const context=await getInviteContext(row.bookingId,f.db);if(!context)throw new Error("context missing");
   expect(context.hosts).toHaveLength(6);expect(context.hosts[0]?.id).toBe(f.ids[2]);expect(context.hosts.filter(host=>host.role==="optional").map(host=>host.id).sort()).toEqual(f.ids.slice(0,2).sort());
   expect(context.managementLinksEnabled).toBe(false);
   const mail=buildMail(context,"created",Temporal.Now.instant());expect(mail.html).not.toContain("/reschedule?");expect(mail.html).not.toContain("/cancel?");
   const [intent]=await f.db.select().from(s.kickoffDeliveries);expect(intent?.recipients).toHaveLength(7);expect(intent?.ownerUserId).toBe(f.ids[2]);expect(intent?.snapshot.meetingKind).toBe("followup");
   let sends=0;await runKickoffDeliveryBatch(dependencies(()=>{sends++;}),f.db);expect(sends).toBe(1);
   expect((await f.db.select().from(s.kickoffDeliveries))[0]?.status).toBe("awaiting_delivery");
   expect((await getFollowupSchedule(f.ws,f.actor,f.id,f.db))).toMatchObject({deliveryState:"reservations_present",schedule:{occurrences:[{bookingId:row.bookingId,inviteStatus:"sent"},{},{}]}});
   expect((await prepareOnboardingFollowups(f.ws,f.actor,f.id,f.db)).kind).toBe("reused");
  }finally{await f.pool.end();}
 });
 test("required calendar conflicts and live holds create assigned issues; resolution permits one retry",async()=>{
  const f=await fixture();try {
   const [busy]=await f.db.insert(s.calendarBusyCache).values({connectionId:f.calendars[0]!.id,startsAt:new Date(f.occurrence.startsAt),endsAt:new Date(f.occurrence.endsAt)}).returning();
   expect(await f.reserve()).toMatchObject({kind:"blocked",issueCode:"kickoff_slot_unavailable",ownerUserId:f.ids[2]});
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);expect(await f.db.select().from(s.bookings)).toHaveLength(1);
   await f.db.delete(s.calendarBusyCache).where(eq(s.calendarBusyCache.id,busy!.id));
   const [hold]=await f.db.insert(s.holds).values({eventTypeId:f.source.eventTypeId,hostUserId:f.ids[3]!,slotStart:new Date(f.occurrence.startsAt),slotEnd:new Date(f.occurrence.endsAt),expiresAt:new Date(Date.now()+600000)}).returning();
   expect(await f.reserve()).toMatchObject({kind:"blocked",issueCode:"kickoff_slot_unavailable"});
   expect((await getFollowupReservations(f.ws,f.actor,f.id,f.db))).toMatchObject({attention:1});
   const blockedSchedule=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);
   if(blockedSchedule.kind!=="found")throw new Error("schedule missing");
   expect(blockedSchedule.schedule?.occurrences[0]).toMatchObject({id:f.occurrence.id,reservationIssue:{code:"kickoff_slot_unavailable",ownerUserId:f.ids[2]}});
   expect(blockedSchedule.schedule?.occurrences[0]?.bookingId).toBeUndefined();
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({attention:1,reservationAttention:1});
   expect(await kickoffDeliveryReport(crypto.randomUUID(),f.db)).toMatchObject({attention:0,reservationAttention:0});
   await f.db.update(s.holds).set({status:"expired"}).where(eq(s.holds.id,hold!.id));expect((await f.reserve()).kind).toBe("reserved");
   expect((await getFollowupReservations(f.ws,f.actor,f.id,f.db))).toMatchObject({attention:0});
   const recovered=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);
   if(recovered.kind!=="found")throw new Error("schedule missing");
   expect(recovered.schedule?.occurrences[0]?.reservationIssue).toBeUndefined();
   expect(recovered.schedule?.occurrences[0]?.bookingId).toBeTruthy();
  }finally{await f.pool.end();}
 });
 test("workspace, approval and kickoff evidence gate reservations; public and generic mutations cannot bypass them",async()=>{
  const f=await fixture();try {
   expect((await reserveOnboardingFollowup(crypto.randomUUID(),f.actor,f.id,f.occurrence.id,2,f.db)).kind).toBe("not_found");
   expect((await reserveOnboardingFollowup(f.ws,{...f.actor,workspaceRole:"member"},f.id,f.occurrence.id,2,f.db)).kind).toBe("forbidden");
   expect((await reserveOnboardingFollowup(f.ws,f.actor,f.id,crypto.randomUUID(),2,f.db)).kind).toBe("not_found");
   expect(await reserveOnboardingFollowup(f.ws,f.actor,f.id,f.occurrence.id,1,f.db)).toMatchObject({kind:"blocked",issueCode:"followup_approval_stale"});
   await f.db.update(s.bookings).set({inviteStatus:"sent"}).where(eq(s.bookings.id,f.source.id));expect(await f.reserve()).toMatchObject({kind:"blocked",issueCode:"kickoff_delivery_unverified"});
   await f.db.update(s.bookings).set({inviteStatus:"delivered"}).where(eq(s.bookings.id,f.source.id));
   expect(await kickoffPubliclyAvailable(f.eventTypeId,f.db)).toBe(false);
   expect((await createHold(f.eventTypeId,f.ids.slice(2),{start:Temporal.Instant.from(f.occurrence.startsAt),end:Temporal.Instant.from(f.occurrence.endsAt)},Temporal.Duration.from({minutes:10}),f.db)).ok).toBe(false);
   const result=await f.reserve();if(result.kind!=="reserved")throw new Error(JSON.stringify(result));
   expect(await appendEvent(result.bookingId,"cancelled",{},f.db)).toMatchObject({ok:false,error:{reason:"followup_managed_schedule"}});
   expect((await previewFollowupSchedule(f.ws,f.actor,f.id,{revision:2,command:{action:"pause"}},f.db)).kind).toBe("previewed");
   expect((await updateEngagementStatus(f.ws,f.actor,f.id,"paused",f.db)).kind).toBe("issued_schedule_requires_reconciliation");
  }finally{await f.pool.end();}
 });
 test("outbox write failure rolls back the booking and preserves a durable assigned failure",async()=>{
  const f=await fixture();try {
   await f.db.execute(sql`create function reject_followup_delivery_test() returns trigger language plpgsql as $$ begin raise exception 'synthetic failure'; end $$`);
   await f.db.execute(sql`create trigger reject_followup_delivery_test before insert on kickoff_deliveries for each row execute function reject_followup_delivery_test()`);
   expect(await f.reserve()).toMatchObject({kind:"blocked",issueCode:"followup_reservation_failed",ownerUserId:f.ids[2]});
   expect(await f.db.select().from(s.bookings)).toHaveLength(1);expect(await f.db.select().from(s.bookingEvents)).toHaveLength(0);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);
   expect((await f.db.select().from(s.followupReservations))[0]?.bookingId).toBeNull();expect(await f.db.select().from(s.followupReservationEvents)).toHaveLength(1);
  }finally{await f.db.execute(sql`drop trigger if exists reject_followup_delivery_test on kickoff_deliveries`);await f.db.execute(sql`drop function if exists reject_followup_delivery_test()`);await f.pool.end();}
 });
 test("delivery rechecks approval and produces an assigned failure before any provider call",async()=>{
  const f=await fixture();try {
   expect((await f.reserve()).kind).toBe("reserved");
   await f.db.update(s.onboardingFollowups).set({approvedRevision:1});let calls=0;
   await runKickoffDeliveryBatch({...dependencies(()=>{calls++;}),credentials:async()=>{calls++;return {calendarId:"primary",accessToken:"synthetic"};}},f.db);
   expect(calls).toBe(0);expect((await f.db.select().from(s.kickoffDeliveries))[0]).toMatchObject({status:"needs_attention",issueCode:"followup_approval_stale",ownerUserId:f.ids[2]});
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("issued follow-up reconciliation",()=>{
 test("moving an issued meeting preserves booking identity, queues one update and replays atomically",async()=>{
  const f=await fixture();try {
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");
   await deliverAll(f);
   const day=Temporal.Instant.from(f.occurrence.startsAt).toZonedDateTimeISO("UTC").toPlainDate().add({days:1}).toString();
   const request=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date:day,time:"11:00"});
   const results=await Promise.all([applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db),applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db)]);
   expect(results.map(row=>row.kind).sort()).toEqual(["applied","reused"]);
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   expect(booking?.startsAt.toISOString()).toBe(`${day}T11:00:00.000Z`);expect(booking?.googleEventId).toBeTruthy();
   const deliveries=await f.db.select().from(s.kickoffDeliveries);expect(deliveries).toHaveLength(2);expect(deliveries.map(row=>row.kind).sort()).toEqual(["created","rescheduled"]);
   expect(new Set(deliveries.map(row=>row.googleEventId)).size).toBe(1);
   await deliverAll(f);expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId)))[0]?.inviteStatus).toBe("delivered");
   expect((await f.db.select().from(s.franchiseOnboarding))[0]?.revision).toBe(3);
   expect(await appendEvent(reserved.bookingId,"cancelled",{},f.db,undefined,request.requestId)).toMatchObject({ok:false,error:{reason:"followup_managed_schedule"}});
  }finally{await f.pool.end();}
 });
 test("required conflicts roll back the reviewed schedule, audit, booking and invitation changes together",async()=>{
  const f=await fixture();try {
   expect((await f.reserve()).kind).toBe("reserved");
   const day=Temporal.Instant.from(f.occurrence.startsAt).toZonedDateTimeISO("UTC").toPlainDate().add({days:1}).toString();
   await f.db.insert(s.calendarBusyCache).values({connectionId:f.calendars[1]!.id,startsAt:new Date(`${day}T11:00:00Z`),endsAt:new Date(`${day}T11:45:00Z`)});
   const request=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date:day,time:"11:00"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db)).kind).toBe("calendar_reconciliation_blocked");
   const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);expect(state).toMatchObject({revision:2,schedule:{occurrences:[{startsAt:f.occurrence.startsAt},{},{}]}});
   expect(await f.db.select().from(s.onboardingFollowupChanges)).toHaveLength(1);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(1);
  }finally{await f.pool.end();}
 });
 test("pause cancels future calls, resume waits for cancellation delivery then creates one fresh booking with history",async()=>{
  const f=await fixture();try {
   const original=await f.reserve();if(original.kind!=="reserved")throw new Error("reserve failed");await deliverAll(f);
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"pause"}),f.db)).kind).toBe("applied");
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,original.bookingId)))[0]?.status).toBe("cancelled");
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"resume"}),f.db)).kind).toBe("applied");
   expect(await reserveOnboardingFollowup(f.ws,f.actor,f.id,f.occurrence.id,4,f.db)).toMatchObject({kind:"blocked",issueCode:"previous_cancellation_unverified"});
   await deliverAll(f);
   const results=await Promise.all([reserveOnboardingFollowup(f.ws,f.actor,f.id,f.occurrence.id,4,f.db),reserveOnboardingFollowup(f.ws,f.actor,f.id,f.occurrence.id,4,f.db)]);
   expect(results.map(row=>row.kind).sort()).toEqual(["reserved","reused"]);
   const fresh=results.find(row=>row.kind==="reserved");if(fresh?.kind!=="reserved")throw new Error(JSON.stringify(results));expect(fresh.bookingId).not.toBe(original.bookingId);
   expect(await f.db.select().from(s.followupBookingHistory)).toHaveLength(2);
   expect((await f.db.select().from(s.onboardingFollowupOccurrences))[0]?.id).toBe(f.occurrence.id);
   await deliverAll(f);
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"end"}),f.db)).kind).toBe("applied");
   expect((await updateEngagementStatus(f.ws,f.actor,f.id,"completed",f.db)).kind).toBe("updated");
   await deliverAll(f);expect((await f.db.select().from(s.kickoffDeliveries)).every(row=>row.status==="delivered")).toBe(true);
  }finally{await f.pool.end();}
 });
 test("an in-flight provider operation blocks changes without modifying the saved plan",async()=>{
  const f=await fixture();try {
   expect((await f.reserve()).kind).toBe("reserved");expect(await claimKickoffDelivery(f.db)).not.toBeNull();
   const request=await reviewed(f,{action:"pause"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db))).toMatchObject({kind:"calendar_reconciliation_blocked"});
   expect(await getFollowupSchedule(f.ws,f.actor,f.id,f.db)).toMatchObject({revision:2,schedule:{status:"planned"}});
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(1);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("follow-up batch changes",()=>{
 test("a cadence shift can reuse vacated slots, while fresh external calendar conflicts still block",async()=>{
  const f=await fixture();try {
   const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(state.kind!=="found"||!state.schedule)throw new Error("missing");
   for(const occurrence of state.schedule.occurrences)expect((await reserveOnboardingFollowup(f.ws,f.actor,f.id,occurrence.id,2,f.db)).kind).toBe("reserved");
   await deliverAll(f);
   const original=await f.db.select().from(s.bookings).where(eq(s.bookings.eventTypeId,f.eventTypeId));
   await f.db.insert(s.calendarBusyCache).values(original.map(booking=>({connectionId:f.calendars[0]!.id,externalEventId:booking.googleEventId,startsAt:booking.startsAt,endsAt:booking.endsAt})));
   const shifted=Temporal.PlainDate.from(state.schedule.rule.anchorDate).add({days:14}).toString();
   const request=await reviewed(f,{action:"configure",rule:{...state.schedule.rule,anchorDate:shifted}});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db)).kind).toBe("applied");
   expect(await f.db.select().from(s.bookings).where(eq(s.bookings.eventTypeId,f.eventTypeId))).toHaveLength(3);
   await deliverAll(f);
   expect((await f.db.select().from(s.kickoffDeliveries)).every(row=>row.status==="delivered")).toBe(true);
   // A later provider sync retaining the conflicting time is new external
   // evidence; the old mutation no longer authorizes ignoring that busy row.
   await f.db.update(s.calendarConnections).set({lastSyncedAt:new Date(Date.now()+1000)});
   const again=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date:shifted,time:"10:00"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,again,f.db)).kind).toBe("calendar_reconciliation_blocked");
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("calendar coverage",()=>{
 test("a larger event-type window cannot reserve outside the protected calendar coverage",async()=>{
  const f=await fixture();try {
   const date=Temporal.Now.plainDateISO("UTC").add({days:100}).toString();
   const request=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date,time:"10:00"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db)).kind).toBe("applied");
   await f.db.update(s.eventTypes).set({rollingWindowDays:365}).where(eq(s.eventTypes.id,f.eventTypeId));
   expect(await reserveOnboardingFollowup(f.ws,f.actor,f.id,f.occurrence.id,3,f.db)).toMatchObject({kind:"blocked",issueCode:"kickoff_calendar_coverage_incomplete"});
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);
  }finally{await f.pool.end();}
 });
});


describe.skipIf(!process.env.TEST_DATABASE_URL)("automatic follow-up reservation",()=>{
 test("enabled schedules reserve automatically once across concurrent sweeps and expose worker health",async()=>{
  const f=await fixture();try {
   await f.db.update(s.workspaceMembers).set({role:"admin"}).where(eq(s.workspaceMembers.userId,f.actor.userId));
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationPending:3,reservationOverdue:0,schedulerStale:true});
   await Promise.all([runFollowupReservationBatch(f.db),runFollowupReservationBatch(f.db)]);
   expect(await f.db.select().from(s.followupReservations)).toHaveLength(3);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(3);
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationPending:0,schedulerStale:false});
   await runFollowupReservationBatch(f.db);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(3);
   await f.db.update(s.kickoffDeliveryWorker).set({lastSweepAt:new Date(0)}).where(eq(s.kickoffDeliveryWorker.name,FOLLOWUP_SCHEDULER_NAME));
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({schedulerStale:true});
  }finally{await f.pool.end();}
 });
 test("an inactive automation membership cannot reserve even while its admin role remains",async()=>{
  const f=await fixture();try {
   await f.db.update(s.workspaceMembers).set({role:"admin",status:"inactive"}).where(eq(s.workspaceMembers.userId,f.actor.userId));
   await runFollowupReservationBatch(f.db);
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);
   expect((await f.db.select().from(s.followupReservations)).every(row=>row.issueCode==="followup_automation_identity_unavailable")).toBe(true);
  }finally{await f.pool.end();}
 });
 test("revoked automation authority is assigned, cooldown limits retries and restoration permits recovery",async()=>{
  const f=await fixture();try {
   await runFollowupReservationBatch(f.db);
   expect((await f.db.select().from(s.followupReservations)).every(row=>row.issueCode==="followup_automation_identity_unavailable"&&row.ownerUserId===f.ids[2])).toBe(true);
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);
   const auditCount=(await f.db.select().from(s.followupReservationEvents)).length;expect(auditCount).toBe(3);
   await runFollowupReservationBatch(f.db);expect(await f.db.select().from(s.followupReservationEvents)).toHaveLength(auditCount);
   await f.db.update(s.workspaceMembers).set({role:"admin"}).where(eq(s.workspaceMembers.userId,f.actor.userId));
   await f.db.update(s.followupReservations).set({updatedAt:new Date(0)});
   await runFollowupReservationBatch(f.db);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(3);
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationAttention:0,reservationPending:0});
  }finally{await f.pool.end();}
 });
 test("unactivated schedules and dates beyond coverage remain unissued; dead-worker backlog is visible without a sweep",async()=>{
  const f=await fixture();try {
   await f.db.update(s.onboardingFollowups).set({enabledAt:null});await runFollowupReservationBatch(f.db);
   expect(await f.db.select().from(s.followupReservations)).toHaveLength(0);expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationPending:0,schedulerStale:false});
   await f.db.update(s.onboardingFollowups).set({enabledAt:new Date(Date.now()-3600000)});
   await f.db.update(s.onboardingFollowupOccurrences).set({updatedAt:new Date(Date.now()-3600000)});
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationPending:3,reservationOverdue:3});
   const date=Temporal.Now.plainDateISO("UTC").add({days:100}).toString();
   const request=await reviewed(f,{action:"move",occurrenceId:f.occurrence.id,date,time:"10:00"});
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,request,f.db)).kind).toBe("applied");
   expect(await kickoffDeliveryReport(f.ws,f.db)).toMatchObject({reservationPending:2,reservationOverdue:2});
  }finally{await f.pool.end();}
 });
 test("a missed unreserved date is an assigned issue instead of disappearing into past history",async()=>{
  const f=await fixture();try {
   await f.db.update(s.onboardingFollowupOccurrences).set({startsAt:new Date(Date.now()-3600000),endsAt:new Date(Date.now()-900000)}).where(eq(s.onboardingFollowupOccurrences.id,f.occurrence.id));
   await runFollowupReservationBatch(f.db);
   expect((await f.db.select().from(s.followupReservations).where(eq(s.followupReservations.occurrenceId,f.occurrence.id)))[0]).toMatchObject({status:"blocked",issueCode:"followup_reservation_missed",ownerUserId:f.ids[2]});
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(0);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("automatic follow-up extension",()=>{
 test("concurrent sweeps extend the horizon once and preserve the original occurrence",async()=>{
  const f=await fixture();try {
   await f.db.update(s.workspaceMembers).set({role:"admin"}).where(eq(s.workspaceMembers.userId,f.actor.userId));
   expect((await f.reserve()).kind).toBe("reserved");
   const now=new Date(new Date(f.occurrence.endsAt).getTime()+3600000);
   await Promise.all([runFollowupReservationBatch(f.db,now),runFollowupReservationBatch(f.db,now)]);
   const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(state.kind!=="found"||!state.schedule)throw new Error("missing");
   expect(state.revision).toBe(3);expect(state.schedule.nextRecurrenceIndex).toBe(4);expect(state.schedule.occurrences).toHaveLength(4);
   expect(state.schedule.occurrences[0]).toMatchObject({id:f.occurrence.id,startsAt:f.occurrence.startsAt});
   expect(state.schedule.occurrences.filter(row=>new Date(row.startsAt)>now)).toHaveLength(3);
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(4);
   await runFollowupReservationBatch(f.db,now);expect(await f.db.select().from(s.onboardingFollowupChanges)).toHaveLength(2);
  }finally{await f.pool.end();}
 });
 test("an overlapping individual exception creates an assigned extension issue and resolves after correction",async()=>{
  const f=await fixture();try {
   await f.db.update(s.workspaceMembers).set({role:"admin"}).where(eq(s.workspaceMembers.userId,f.actor.userId));
   expect((await f.reserve()).kind).toBe("reserved");
   const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(state.kind!=="found"||!state.schedule)throw new Error("missing");
   const second=state.schedule.occurrences[1]!,date=Temporal.PlainDate.from(state.schedule.rule.anchorDate).add({days:42}).toString();
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"move",occurrenceId:second.id,date,time:"10:00"}),f.db)).kind).toBe("applied");
   const now=new Date(new Date(f.occurrence.endsAt).getTime()+3600000);await runFollowupReservationBatch(f.db,now);
   expect(await getFollowupSchedule(f.ws,f.actor,f.id,f.db)).toMatchObject({extensionIssue:{code:"followup_extension_schedule_invalid",ownerUserId:f.ids[2]}});
   expect(await kickoffDeliveryReport(f.ws,f.db,now)).toMatchObject({extensionAttention:1});
   const corrected=Temporal.PlainDate.from(date).add({days:1}).toString();
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"move",occurrenceId:second.id,date:corrected,time:"10:00"}),f.db)).kind).toBe("applied");
   expect((await f.db.select().from(s.onboardingFollowupSchedules))[0]?.extensionCheckedAt).toBeNull();await runFollowupReservationBatch(f.db,now);
   expect(await getFollowupSchedule(f.ws,f.actor,f.id,f.db)).toMatchObject({extensionIssue:null});
   expect((await f.db.select().from(s.followupSchedulerEvents)).map(row=>row.outcome)).toEqual(["blocked","resolved"]);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("follow-up client contact",()=>{
 test("defaults to the kickoff invitee; saving moves booked future follow-ups without emailing the team",async()=>{
  const f=await fixture();try {
   const [initial]=await f.db.select().from(s.franchiseOnboarding);
   expect(await resolveClientContact(initial!,f.db)).toEqual({name:"Franchisee",email:"owner@example.invalid",source:"kickoff"});
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");await deliverAll(f);
   const input={revision:2,requestId:crypto.randomUUID(),name:"Owner Branded",email:"Owner@Brand.example"};
   const results=await Promise.all([updateOnboardingClientContact(f.ws,f.actor,f.id,input,f.db),updateOnboardingClientContact(f.ws,f.actor,f.id,input,f.db)]);
   expect(results.map(row=>row.kind).sort()).toEqual(["applied","reused"]);
   expect(results.find(row=>row.kind==="applied")).toMatchObject({appliedRevision:3,updatedBookings:1,contact:{email:"owner@brand.example",source:"manual"}});
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   expect(booking).toMatchObject({inviteeEmail:"owner@brand.example",inviteeName:"Owner Branded",inviteStatus:"none"});
   expect((await f.db.select().from(s.onboardingFollowups))[0]?.approvedRevision).toBe(3);
   const deliveries=await f.db.select().from(s.kickoffDeliveries).orderBy(s.kickoffDeliveries.sequence);
   expect(deliveries).toHaveLength(2);
   expect(deliveries[1]).toMatchObject({kind:"rescheduled",recipients:[{email:"owner@brand.example",status:"pending"}],googleEventId:deliveries[0]!.googleEventId});
   expect(deliveries[1]?.snapshot.deliveryReason).toBe("invitee_changed");
   const mails:import("../../src/notifications/mailer").InviteMail[]=[];
   await runKickoffDeliveryBatch({...dependencies(),mail:async message=>{mails.push(message);return {accepted:[message.to,...message.cc??[]],rejected:[]};}},f.db);
   expect(mails).toHaveLength(1);expect(mails[0]).toMatchObject({to:"owner@brand.example",cc:[]});expect(mails[0]?.subject.startsWith("Confirmed:")).toBe(true);
   await deliverAll(f);expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId)))[0]?.inviteStatus).toBe("delivered");
   // A generic caller cannot change who a booking invites.
   expect(await appendEvent(reserved.bookingId,"invitee_changed",{email:"x@example.invalid",name:"X",previousEmail:"owner@brand.example"},f.db)).toMatchObject({ok:false,error:{reason:"followup_managed_schedule"}});
   expect(await appendEvent(reserved.bookingId,"invitee_changed",{email:"x@example.invalid",name:"X",previousEmail:"owner@brand.example"},f.db,undefined,input.requestId)).toMatchObject({ok:false,error:{reason:"followup_managed_schedule"}});
   // New bookings use the saved contact, not the kickoff invitee.
   const state=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(state.kind!=="found"||!state.schedule)throw new Error("schedule missing");
   const second=await reserveOnboardingFollowup(f.ws,f.actor,f.id,state.schedule.occurrences[1]!.id,3,f.db);if(second.kind!=="reserved")throw new Error(JSON.stringify(second));
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,second.bookingId)))[0]?.inviteeEmail).toBe("owner@brand.example");
   expect(await updateOnboardingClientContact(f.ws,f.actor,f.id,{...input,revision:3,requestId:crypto.randomUUID()},f.db)).toMatchObject({kind:"unchanged"});
   expect(await updateOnboardingClientContact(f.ws,f.actor,f.id,{...input,name:"Someone else"},f.db)).toMatchObject({kind:"request_conflict"});
  }finally{await f.pool.end();}
 });
 test("an in-flight invitation or stale revision leaves the contact and invitations unchanged",async()=>{
  const f=await fixture();try {
   expect((await f.reserve()).kind).toBe("reserved");
   expect(await updateOnboardingClientContact(f.ws,f.actor,f.id,{revision:1,requestId:crypto.randomUUID(),name:"Owner",email:"owner@brand.example"},f.db)).toMatchObject({kind:"revision_conflict"});
   expect(await claimKickoffDelivery(f.db)).not.toBeNull();
   expect(await updateOnboardingClientContact(f.ws,f.actor,f.id,{revision:2,requestId:crypto.randomUUID(),name:"Owner",email:"owner@brand.example"},f.db)).toMatchObject({kind:"calendar_reconciliation_blocked"});
   const [onboarding]=await f.db.select().from(s.franchiseOnboarding);expect(onboarding).toMatchObject({revision:2,clientContact:null});
   expect(await f.db.select().from(s.onboardingContactChanges)).toHaveLength(0);expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(1);
   expect(await updateOnboardingClientContact(f.ws,{...f.actor,workspaceRole:"member"},f.id,{revision:2,requestId:crypto.randomUUID(),name:"Owner",email:"owner@brand.example"},f.db)).toMatchObject({kind:"forbidden"});
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("ended follow-ups for meeting notes",()=>{
 test("pagination crosses fifty undelivered rows with identical timestamps without losing a delivered meeting",async()=>{
  const f=await fixture();try {
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");
   await deliverAll(f);
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   const [reservation]=await f.db.select().from(s.followupReservations).where(eq(s.followupReservations.bookingId,reserved.bookingId));
   const [occurrence]=await f.db.select().from(s.onboardingFollowupOccurrences).where(eq(s.onboardingFollowupOccurrences.id,reservation!.occurrenceId));
   const ids=Array.from({length:51},(_,i)=>`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`);
   expect(ids.at(-1)! < booking!.id).toBe(true);
   for(const [i,id] of ids.entries()) {
    const oid=crypto.randomUUID();
    await f.db.insert(s.bookings).values({...booking!,id,cancelToken:crypto.randomUUID(),rescheduleToken:crypto.randomUUID()});
    await f.db.insert(s.onboardingFollowupOccurrences).values({...occurrence!,id:oid,position:100+i});
    await f.db.insert(s.followupReservations).values({...reservation!,occurrenceId:oid,bookingId:id});
   }
   const since=new Date(booking!.endsAt.getTime()-60_000),until=new Date(booking!.endsAt.getTime()+60_000);
   const first=await listEndedFollowupsPage(f.ws,since,until,null,f.db);
   expect(first.meetings).toEqual([]);
   expect(first.nextCursor).toEqual({endsAt:booking!.endsAt.toISOString(),bookingId:ids[49]!});
   const second=await listEndedFollowupsPage(f.ws,since,until,first.nextCursor,f.db);
   expect(second.meetings.map(m=>m.bookingId)).toEqual([reserved.bookingId]);
   expect(second.nextCursor).toBeNull();
   expect(await listEndedFollowupsPage(crypto.randomUUID(),since,until,null,f.db)).toEqual({meetings:[],nextCursor:null});
  }finally{await f.pool.end();}
 });
 test("lists delivered follow-ups in the window with their calendar event, and nothing cancelled or foreign",async()=>{
  const f=await fixture();try {
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   const around={since:new Date(booking!.endsAt.getTime()-60_000),until:new Date(booking!.endsAt.getTime()+60_000)};
   expect(await listEndedFollowups(f.ws,around.since,around.until,f.db)).toEqual([]);
   await deliverAll(f);
   const [listed]=await listEndedFollowups(f.ws,around.since,around.until,f.db);
   expect(listed).toMatchObject({bookingId:reserved.bookingId,sourceProjectKey:"reserve",calendar:{organizerUserId:f.ids[2],calendarId:"primary"}});
   expect(listed?.calendar.eventId).toBe((await f.db.select().from(s.kickoffDeliveries))[0]!.googleEventId);
   expect(await listEndedFollowups(crypto.randomUUID(),around.since,around.until,f.db)).toEqual([]);
   expect(await listEndedFollowups(f.ws,around.until,new Date(around.until.getTime()+60_000),f.db)).toEqual([]);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("durable meeting-notes queue",()=>{
 test("retains undelivered meetings over long outages, fences stale acknowledgements, and finishes idempotently",async()=>{
  const f=await fixture();try {
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");
   const [b]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   const since=new Date(b!.endsAt.getTime()-60_000),now=new Date(b!.endsAt.getTime()+21*60_000);
   const jobs=await Promise.all([claimMeetingNotes(f.ws,since,now,f.db),claimMeetingNotes(f.ws,since,now,f.db)]);
   expect(jobs.filter(Boolean)).toHaveLength(1);const job=jobs.find(Boolean)!;
   expect((await readClaimedMeeting(f.ws,job.bookingId,f.db))?.calendar).toBeNull();
   expect(await finishMeetingNotes(crypto.randomUUID(),job.bookingId,job.leaseToken,"complete",now,f.db)).toBe(false);
   const futureEnd=new Date(now.getTime()+60*86400_000);
   await f.db.update(s.bookings).set({endsAt:futureEnd}).where(eq(s.bookings.id,reserved.bookingId));
   const futureHealth=await meetingNotesHealth(f.ws,new Date(now.getTime()+3600_000),f.db);
   expect(futureHealth.expired).toBe(0);
   expect(new Date(futureHealth.oldest_due!).getTime()).toBe(futureEnd.getTime()+20*60_000);
   await f.db.update(s.bookings).set({endsAt:b!.endsAt}).where(eq(s.bookings.id,reserved.bookingId));
   const later=new Date(now.getTime()+30*86400_000);
   const retry=await claimMeetingNotes(f.ws,since,later,f.db);expect(retry?.bookingId).toBe(job.bookingId);expect(retry?.attempts).toBe(2);
   expect(retry?.leaseToken).not.toBe(job.leaseToken);
   expect(await finishMeetingNotes(f.ws,job.bookingId,job.leaseToken,"complete",later,f.db)).toBe(false);
   await deliverAll(f);
   expect((await readClaimedMeeting(f.ws,job.bookingId,f.db))?.calendar?.calendarId).toBe("primary");
   expect(await finishMeetingNotes(f.ws,job.bookingId,retry!.leaseToken,"failed",later,f.db)).toBe(true);
   expect((await meetingNotesHealth(f.ws,later,f.db)).failed).toBe(1);
   expect(await claimMeetingNotes(f.ws,since,new Date(later.getTime()+14*60_000),f.db)).toBeNull();
   const due=new Date(later.getTime()+15*60_000),third=await claimMeetingNotes(f.ws,since,due,f.db);expect(third?.attempts).toBe(3);
   expect(await finishMeetingNotes(f.ws,job.bookingId,third!.leaseToken,"complete",due,f.db)).toBe(true);
   expect(await finishMeetingNotes(f.ws,job.bookingId,third!.leaseToken,"complete",due,f.db)).toBe(false);
   expect(await claimMeetingNotes(f.ws,since,new Date(due.getTime()+86400_000),f.db)).toBeNull();
   expect((await meetingNotesHealth(f.ws,due,f.db)).pending).toBe(0);
   await expect(claimMeetingNotes(f.ws,new Date(since.getTime()-1),due,f.db)).rejects.toThrow("meeting_notes_start_conflict");
  }finally{await f.pool.end();}
 });
 test("late notes remain eligible after no-notes acknowledgement; cancelled meetings cannot be claimed",async()=>{
  const f=await fixture();try{
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");
   const [b]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId));
   const since=new Date(b!.endsAt.getTime()-60_000),now=new Date(b!.endsAt.getTime()+21*60_000);
   const first=await claimMeetingNotes(f.ws,since,now,f.db);
   expect(await finishMeetingNotes(f.ws,first!.bookingId,first!.leaseToken,"no_notes",now,f.db)).toBe(true);
   expect(await claimMeetingNotes(f.ws,since,new Date(now.getTime()+3600_000),f.db)).toBeNull();
   const next=await claimMeetingNotes(f.ws,since,new Date(now.getTime()+86400_000),f.db);expect(next?.bookingId).toBe(first?.bookingId);
   await f.db.update(s.bookings).set({status:"cancelled"}).where(eq(s.bookings.id,reserved.bookingId));
   expect(await claimMeetingNotes(f.ws,since,new Date(now.getTime()+2*86400_000),f.db)).toBeNull();
   expect((await meetingNotesHealth(f.ws,now,f.db)).pending).toBe(0);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("organizer calendar time reconciliation",()=>{
 async function calendarFixture(){
  const f=await fixture();const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("reserve failed");await deliverAll(f);
  const [delivery]=await f.db.select().from(s.kickoffDeliveries).where(eq(s.kickoffDeliveries.bookingId,reserved.bookingId));
  const organizer=delivery!.snapshot.hosts[0]!;
  const [connection]=await f.db.insert(s.calendarConnections).values({userId:organizer.id,externalCalendarId:"primary",lastSyncedAt:new Date(),fullSyncedAt:new Date()}).returning();
  const start=new Date(new Date(f.occurrence.startsAt).getTime()-2*3600000),end=new Date(start.getTime()+45*60000);
  const observedAt=new Date(Date.now()+1000);
  const google={id:delivery!.googleEventId,status:"confirmed",etag:"v1",updated:observedAt.toISOString(),organizer:{email:organizer.email},start:{dateTime:start.toISOString()},end:{dateTime:end.toISOString()},extendedProperties:{private:{tourscaleBookingId:reserved.bookingId,tourscaleDeliveryId:delivery!.id,tourscaleSequence:String(delivery!.sequence)}}};
  return {...f,reserved,delivery:delivery!,connection:connection!,google,start,end,observedAt};
 }
 test("imports a two-hour move once, preserves verified delivery and the event projection, and updates the occurrence",async()=>{
  const f=await calendarFixture();try{
   const before=(await f.db.select().from(s.franchiseOnboarding))[0]!;
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db,f.observedAt);
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db,f.observedAt);
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId));
   expect(booking!.startsAt.toISOString()).toBe(f.start.toISOString());expect(booking!.inviteStatus).toBe("delivered");
   const [occurrence]=await f.db.select().from(s.onboardingFollowupOccurrences).where(eq(s.onboardingFollowupOccurrences.id,f.occurrence.id));
   expect(occurrence!.startsAt.toISOString()).toBe(f.start.toISOString());expect(occurrence!.exception).toBe(true);
   expect((await f.db.select().from(s.franchiseOnboarding))[0]!.revision).toBe(before.revision+1);
   expect((await f.db.select().from(s.onboardingFollowups))[0]!.approvedRevision).toBe(before.revision+1);
   const events=await f.db.select().from(s.bookingEvents).where(eq(s.bookingEvents.bookingId,f.reserved.bookingId));
   expect(events.filter(e=>e.kind==="rescheduled")).toHaveLength(1);
   expect((await rebuildProjection(f.reserved.bookingId,f.db)).ok).toBe(true);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.inviteStatus).toBe("delivered");
   expect(await f.db.select().from(s.kickoffDeliveries)).toHaveLength(1);
   // Old provider versions cannot move it back.
   await reconcileCalendarBookingTimes(f.connection.id,[{...f.google,updated:new Date(f.observedAt.getTime()-1).toISOString(),start:{dateTime:f.occurrence.startsAt},end:{dateTime:f.occurrence.endsAt}}],f.db);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.startsAt.toISOString()).toBe(f.start.toISOString());
  }finally{await f.pool.end();}
 });
 test("unchanged newer observations fence an older move, and cancelled bookings stay cancelled",async()=>{
  const f=await calendarFixture();try{
   await reconcileCalendarBookingTimes(f.connection.id,[{...f.google,updated:new Date(f.observedAt.getTime()+1000).toISOString(),start:{dateTime:f.occurrence.startsAt},end:{dateTime:f.occurrence.endsAt}}],f.db);
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.startsAt.toISOString()).toBe(f.occurrence.startsAt);
   await f.db.update(s.bookings).set({status:"cancelled"}).where(eq(s.bookings.id,f.reserved.bookingId));
   await reconcileCalendarBookingTimes(f.connection.id,[{...f.google,updated:new Date(f.observedAt.getTime()+2000).toISOString()}],f.db);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.status).toBe("cancelled");
   expect((await f.db.select().from(s.bookingEvents).where(eq(s.bookingEvents.bookingId,f.reserved.bookingId))).filter(e=>e.kind==="rescheduled")).toHaveLength(0);
  }finally{await f.pool.end();}
 });
 test("a reminder uses the imported time source once and projects a verified receipt",async()=>{
  const f=await calendarFixture();try{
   const start=new Date(Math.ceil((Date.now()+3600000)/3600000)*3600000),end=new Date(start.getTime()+45*60000);
   await f.db.update(s.schedules).set({rules:Array.from({length:7},(_,i)=>({dow:i+1,start:"00:00",end:"23:59"}))});
   await reconcileCalendarBookingTimes(f.connection.id,[{...f.google,start:{dateTime:start.toISOString()},end:{dateTime:end.toISOString()}}],f.db);
   await queueKickoffReminder(f.reserved.bookingId,f.db);await queueKickoffReminder(f.reserved.bookingId,f.db);
   const deliveries=await f.db.select().from(s.kickoffDeliveries);
   expect(deliveries.filter(d=>d.kind==="reminder")).toHaveLength(1);
   const events=await f.db.select().from(s.bookingEvents).where(eq(s.bookingEvents.bookingId,f.reserved.bookingId));
   expect(deliveries.find(d=>d.kind==="reminder")!.sourceEventId).toBe(events.find(e=>e.kind==="rescheduled")!.id);
   await deliverAll(f);
   const after=await f.db.select().from(s.bookingEvents).where(eq(s.bookingEvents.bookingId,f.reserved.bookingId));
   expect((await f.db.select().from(s.kickoffDeliveries)).find(d=>d.kind==="reminder")!.issueCode).toBeNull();
   expect(after.filter(e=>e.kind==="reminder_sent")).toHaveLength(1);
   expect((await rebuildProjection(f.reserved.bookingId,f.db)).ok).toBe(true);
  }finally{await f.pool.end();}
 });
 test("ignores a move by an organizer who is no longer an active member",async()=>{
  const f=await calendarFixture();try{
   const membership=eq(s.workspaceMembers.userId,f.connection.userId);
   const startsAt=async()=>(await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.startsAt.toISOString();
   await f.db.update(s.workspaceMembers).set({status:"inactive"}).where(membership);
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db,f.observedAt);
   expect(await startsAt()).toBe(f.occurrence.startsAt);
   expect(await f.db.select().from(s.bookingCalendarObservations)).toHaveLength(0);
   await f.db.update(s.workspaceMembers).set({status:"active"}).where(membership);
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db,f.observedAt);
   expect(await startsAt()).toBe(f.start.toISOString());
  }finally{await f.pool.end();}
 });
 for(const first of ["deactivation","move"] as const)test(`a move and a deactivation at the same moment: the ${first} is first`,async()=>{
  const f=await calendarFixture();try{
   const organizer=f.connection.userId,admin=f.actor.userId;expect(organizer).not.toBe(admin);
   await f.db.update(s.workspaceMembers).set({role:"admin"}).where(eq(s.workspaceMembers.userId,admin));
   const deactivate=(db:Db)=>updateManagedUser(admin,organizer,{status:"inactive"},f.ws,db);
   const move=(db:Db)=>reconcileCalendarBookingTimes(f.connection.id,[f.google],db,f.observedAt);
   const [,,waited]=first==="deactivation"?await overlap(f.db,deactivate,()=>move(f.db)):await overlap(f.db,move,()=>deactivate(f.db));
   expect((await f.db.select().from(s.workspaceMembers).where(eq(s.workspaceMembers.userId,organizer)))[0]!.status).toBe("inactive");
   const [booking]=await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId));
   expect(booking!.startsAt.toISOString()).toBe(first==="deactivation"?f.occurrence.startsAt:f.start.toISOString());
   expect(waited).toBe(true);
  }finally{await f.pool.end();}
 });
 test("an older webhook delivery is sent after the meeting's roster has changed",async()=>{
  const f=await calendarFixture();try{
   await f.db.update(s.bookings).set({hostUserIds:[f.connection.userId]}).where(eq(s.bookings.id,f.reserved.bookingId));
   await expect(getInviteContext(f.reserved.bookingId,f.db)).rejects.toThrow("roster_unavailable");
   const hook=await createWebhook({url:"https://hook.example.test",events:["*"]},f.db,f.ws),deliveryId=crypto.randomUUID();
   await createWebhookDelivery({id:deliveryId,webhookId:hook.id,event:"booking.created"},f.db);
   await deliverWebhook({webhookId:hook.id,deliveryId,event:"booking.created",body:JSON.stringify({data:{booking:{id:f.reserved.bookingId}}})},{retryCount:0,retryLimit:8},{
    getWebhook:id=>getWebhook(id,f.db),getEventWorkspaceId:body=>getEventWorkspaceId(body,f.db),recordAttempt:(id,outcome)=>recordWebhookDeliveryAttempt(id,outcome,f.db),
    fetch:async()=>new Response(null,{status:204}),nowMs:()=>Date.now()});
   expect(await listWebhookDeliveries(hook.id,5,f.db)).toMatchObject([{status:"delivered",attempts:1}]);
  }finally{await f.pool.end();}
 });
 test("ignores attendee copies and refuses wrong event identity without changing a booking",async()=>{
  const f=await calendarFixture();try{
   const [other]=await f.db.insert(s.calendarConnections).values({userId:f.ids[1]!,externalCalendarId:"primary"}).returning();
   await reconcileCalendarBookingTimes(other!.id,[f.google],f.db);
   await expect(reconcileCalendarBookingTimes(f.connection.id,[{...f.google,extendedProperties:{private:{...f.google.extendedProperties.private,tourscaleBookingId:crypto.randomUUID()}}}],f.db)).rejects.toThrow("identity_conflict");
   expect(await f.db.select().from(s.bookingCalendarObservations)).toHaveLength(0);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.reserved.bookingId)))[0]!.startsAt.toISOString()).toBe(f.occurrence.startsAt);
  }finally{await f.pool.end();}
 });
 test("holds a concurrent reminder send and retires the old unsent reminder after recovery",async()=>{
  const f=await calendarFixture();try{
   const [reminder]=await f.db.insert(s.kickoffDeliveries).values({...f.delivery,id:crypto.randomUUID(),sequence:undefined,kind:"reminder",status:"processing",mailStartedAt:null,mailAcceptedAt:null,attemptCount:1,messageId:"<calendar-reminder-test>",calendarVerifiedAt:null}).returning();
   await expect(reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db)).rejects.toThrow("unsettled");
   await f.db.update(s.kickoffDeliveries).set({status:"needs_attention",issueCode:"reminder_calendar_unverified"}).where(eq(s.kickoffDeliveries.id,reminder!.id));
   await reconcileCalendarBookingTimes(f.connection.id,[f.google],f.db);
   expect((await f.db.select().from(s.kickoffDeliveries).where(eq(s.kickoffDeliveries.id,reminder!.id)))[0]!.status).toBe("superseded");
  }finally{await f.pool.end();}
 });
});


describe.skipIf(!process.env.TEST_DATABASE_URL)("verified Workspace contact synchronization",()=>{
 async function evidence(f:Awaited<ReturnType<typeof fixture>>) {
  const [o]=await f.db.select().from(s.franchiseOnboarding);
  return {requestId:crypto.randomUUID(),sourceWorkspaceId:o!.sourceWorkspaceId,sourceProjectKey:o!.sourceProjectKey,locationKey:o!.input.locationKey,primaryContactId:o!.input.primaryContactId,name:"Franchisee",email:"owner@brand.example",previousEmail:"owner@example.invalid",accountId:crypto.randomUUID(),googleUserId:"123456789012345678901",verifiedAt:new Date().toISOString()};
 }
 test("changes future invitations once, preserves kickoff and does not undo a later manual choice",async()=>{
  const f=await fixture();try{
   const booked=await f.reserve();if(booked.kind!=="reserved")throw Error("reserve");await deliverAll(f);
   const input=await evidence(f),sync=()=>syncWorkspaceClientContact(f.ws,f.actor,f.id,input,f.db);
   expect((await Promise.all([sync(),sync()])).map(r=>r.kind).sort()).toEqual(["applied","reused"]);
   expect(await f.db.select().from(s.onboardingContactChanges)).toHaveLength(1);
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,f.source.id)))[0]!.inviteeEmail).toBe("owner@example.invalid");
   const booking=(await f.db.select().from(s.bookings).where(eq(s.bookings.id,booked.bookingId)))[0]!;
   expect(booking.inviteeEmail).toBe(input.email);expect(booking.startsAt.toISOString()).toBe(f.occurrence.startsAt);
   const deliveries=await f.db.select().from(s.kickoffDeliveries);expect(deliveries).toHaveLength(2);expect(new Set(deliveries.map(d=>d.googleEventId)).size).toBe(1);
   await deliverAll(f);
   expect((await updateOnboardingClientContact(f.ws,f.actor,f.id,{revision:3,requestId:crypto.randomUUID(),name:"Other client",email:"other@example.invalid",source:"manual"},f.db)).kind).toBe("applied");
   expect((await sync()).kind).toBe("reused");
   expect((await f.db.select().from(s.franchiseOnboarding))[0]!.clientContact!.email).toBe("other@example.invalid");
   expect((await syncWorkspaceClientContact(f.ws,f.actor,f.id,{...input,requestId:crypto.randomUUID()},f.db)).kind).toBe("manual_override");
  }finally{await f.pool.end();}
 });
 test("rejects stale evidence, wrong source and non-admin callers without any mutation",async()=>{
  const f=await fixture();try{
   const input=await evidence(f);
   expect((await syncWorkspaceClientContact(f.ws,{...f.actor,workspaceRole:"member"},f.id,input,f.db)).kind).toBe("forbidden");
   for(const patch of [{sourceWorkspaceId:crypto.randomUUID()},{sourceProjectKey:"other"},{locationKey:crypto.randomUUID()},{primaryContactId:"9999999999999999999"}])expect((await syncWorkspaceClientContact(f.ws,f.actor,f.id,{...input,...patch},f.db)).kind).toBe("source_mismatch");
   expect((await syncWorkspaceClientContact(f.ws,f.actor,f.id,{...input,verifiedAt:new Date(Date.now()-180001).toISOString()},f.db)).kind).toBe("workspace_evidence_stale");
   expect((await syncWorkspaceClientContact(f.ws,f.actor,f.id,{...input,verifiedAt:new Date(Date.now()+60000).toISOString()},f.db)).kind).toBe("workspace_evidence_stale");
   expect(await f.db.select().from(s.onboardingContactChanges)).toHaveLength(0);
   expect((await f.db.select().from(s.franchiseOnboarding))[0]!.revision).toBe(2);
  }finally{await f.pool.end();}
 });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("kickoff and check-in meeting notes",()=>{
 test("discovers both bound meeting types once, keeps undelivered meetings visible, and excludes cancelled and foreign bookings",async()=>{
  const f=await fixture();try{
   const {prepareOnboardingCheckin}=await import("../../src/db/prepare-checkin-repo");
   const prepared=await prepareOnboardingCheckin(f.ws,f.actor,f.id,f.db);if(prepared.kind!=="created")throw Error("checkin fixture");
   const since=new Date(f.source.startsAt.getTime()-60000),now=new Date(f.source.endsAt.getTime()+21*60000);
   const [checkin]=await f.db.insert(s.bookings).values({...f.source,id:crypto.randomUUID(),eventTypeId:prepared.eventTypeId,cancelToken:crypto.randomUUID(),rescheduleToken:crypto.randomUUID()}).returning();
   const discovered=[];
   for(let i=0;i<2;i++){
    const claimed=await claimMeetingNotes(f.ws,since,now,f.db);expect(claimed).not.toBeNull();discovered.push(claimed!.bookingId);
    const meeting=await readClaimedMeeting(f.ws,claimed!.bookingId,f.db);expect(meeting?.sourceProjectKey).toBe("reserve");expect(meeting?.calendar).toBeNull();
    expect(await readClaimedMeeting(crypto.randomUUID(),claimed!.bookingId,f.db)).toBeNull();
    expect(await finishMeetingNotes(f.ws,claimed!.bookingId,claimed!.leaseToken,"complete",now,f.db)).toBe(true);
   }
   expect(discovered.sort()).toEqual([f.source.id,checkin!.id].sort());
   expect(await claimMeetingNotes(f.ws,since,now,f.db)).toBeNull();
   expect((await listEndedFollowupsPage(f.ws,since,now,null,f.db)).meetings).toHaveLength(0);
   // Copy a synthetic verified calendar receipt to each meeting; no provider writes.
   const booked=await f.reserve();if(booked.kind!=="reserved")throw Error("followup fixture");await deliverAll(f);
   const [delivery]=await f.db.select().from(s.kickoffDeliveries),[event]=await f.db.select().from(s.bookingEvents).where(eq(s.bookingEvents.id,delivery!.sourceEventId));
   for(const bookingId of discovered){
    const eventId=crypto.randomUUID();await f.db.insert(s.bookingEvents).values({...event!,id:eventId,bookingId});
    await f.db.insert(s.kickoffDeliveries).values({...delivery!,id:crypto.randomUUID(),sequence:undefined,bookingId,sourceEventId:eventId,messageId:crypto.randomUUID(),googleEventId:`synthetic-${bookingId}`});
   }
   expect((await listEndedFollowupsPage(f.ws,since,now,null,f.db)).meetings.map(m=>m.bookingId).sort()).toEqual(discovered.sort());
   await f.db.update(s.bookings).set({status:"cancelled"}).where(eq(s.bookings.id,checkin!.id));
   expect(await readClaimedMeeting(f.ws,checkin!.id,f.db)).toBeNull();
   expect((await listEndedFollowupsPage(f.ws,since,now,null,f.db)).meetings.map(m=>m.bookingId)).toEqual([f.source.id]);
  }finally{await f.pool.end();}
 });
});
describe.skipIf(!process.env.TEST_DATABASE_URL)("skipping one follow-up and reading the series",()=>{
 test("skip cancels one booked call through the reviewed change; the series reads it back with the kickoff",async()=>{
  const f=await fixture();try {
   const reserved=await f.reserve();if(reserved.kind!=="reserved")throw new Error("booking missing");
   const before=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(before.kind!=="found"||!before.schedule)throw new Error("schedule missing");
   const others=before.schedule.occurrences.slice(1);
   expect((await applyFollowupSchedule(f.ws,f.actor,f.id,await reviewed(f,{action:"skip",occurrenceId:f.occurrence.id}),f.db)).kind).toBe("applied");
   expect((await f.db.select().from(s.bookings).where(eq(s.bookings.id,reserved.bookingId)))[0]?.status).toBe("cancelled");
   expect((await f.db.select().from(s.kickoffDeliveries).where(eq(s.kickoffDeliveries.bookingId,reserved.bookingId))).map(row=>row.kind).sort()).toEqual(["cancelled","created"]);
   const after=await getFollowupSchedule(f.ws,f.actor,f.id,f.db);if(after.kind!=="found"||!after.schedule)throw new Error("schedule missing");
   expect(after.schedule.occurrences[0]).toMatchObject({id:f.occurrence.id,status:"cancelled"});
   expect(after.schedule.occurrences.slice(1)).toEqual(others);
   expect(after.schedule.status).toBe("planned");
   expect((await previewFollowupSchedule(f.ws,f.actor,f.id,{revision:after.revision,command:{action:"skip",occurrenceId:f.occurrence.id}},f.db))).toMatchObject({kind:"previewed",preview:{canApply:false}});

   const series=await getEngagementSeries(f.ws,f.actor,f.id,f.db);if(!series)throw new Error("series missing");
   expect(series.meetings.map(m=>[m.kind,m.state])).toEqual([["kickoff","held"],["followup","cancelled"],["followup","planned"],["followup","planned"]]);
   expect(series.meetings[1]).toMatchObject({occurrenceId:f.occurrence.id,bookingId:reserved.bookingId});
   expect(series.progress).toMatchObject({held:1,total:3,noShows:0,next:{occurrenceId:others[0]!.id}});
   expect(series.onboarding).toMatchObject({sourceProjectKey:"reserve",locationName:"Sample City",stage:"followups"});
   expect(series.schedule).toMatchObject({status:"planned",revision:after.revision,rule:{cadence:"biweekly"}});
   expect(series.eventTypes.map(t=>[t.kind,t.published])).toEqual([["kickoff",false],["followup",false]]);
   expect(series.people.find(p=>p.userId===f.ids[2])).toMatchObject({attendance:"required"});
   expect(series.people.find(p=>p.userId===f.ids[0])).toMatchObject({attendance:"optional"});
   const [listed]=await listEngagementSeries(f.ws,f.actor,{},f.db);
   expect(listed).toMatchObject({id:f.id,progress:{held:1,total:3}});
   expect(listed && "meetings" in listed).toBe(false);
   // A window adds booked meetings only: the kickoff and the cancelled call, never the planned dates.
   const [windowed]=await listEngagementSeries(f.ws,f.actor,{meetings:{from:new Date(Date.now()-86400_000),to:new Date(Date.now()+90*86400_000)}},f.db);
   expect(windowed?.meetings?.map(m=>[m.kind,m.state])).toEqual([["kickoff","held"],["followup","cancelled"]]);
   expect(windowed?.meetings?.[1]?.hostUserIds.length).toBeGreaterThan(0);
   expect(await getEngagementSeries(crypto.randomUUID(),f.actor,f.id,f.db)).toBeNull();
  }finally{await f.pool.end();}
 });
});
