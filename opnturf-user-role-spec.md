# OpnTurf — User Role & Interaction Architecture Spec
**Version:** 0.2 (AI/Human Implementation Reference)
**Last Updated:** 2026-05-24

---

## Overview

OpnTurf is a sports facility booking marketplace. It connects **Renters** (people booking space) with **Listing Account Admins** (facility owners/operators) through a platform that handles discovery, scheduling, and payment.

There are five distinct actor roles:

| Role | Description |
|---|---|
| **Guest** | Unauthenticated user browsing or completing a one-time booking |
| **Standard User** | Registered user who books spaces and manages their own reservations |
| **Listing Account Admin** | Operator who manages one or more facilities, publishes availability, and receives payouts |
| **Listing Account User** | Staff member added by a Listing Account Admin with scoped permissions |
| **Super Admin** | Internal OpnTurf staff with platform-wide management and audit capabilities |

---

## Payment Architecture

**Model:** Stripe Connect — Destination Charges

The Renter pays the total at checkout. The total is composed of:

- **Listing price** — set by the Listing Account Admin; this is what they receive in full
- **OpnTurf convenience fee** — 5% of the listing price, added on top, retained by OpnTurf
- **Stripe processing fee** — added on top, passed through to the Renter

The Listing Account Admin receives exactly their listing price to their connected Stripe account. They never see or absorb any fees.

**Implications for implementation:**
- Use Stripe Connect `destination` parameter on charge creation, with `application_fee_amount` set to 5% of listing price
- Stripe fees are calculated on total charge (listing + convenience fee), passed to Renter
- Refund logic must reverse the destination transfer; the convenience fee is only refunded per the refund policy below
- A Listing Account must have a verified connected Stripe account before any availability can be published as bookable

---

## Refund Policy

- **Platform minimum:** Cancellation requests must be submitted at least 24 hours before the start of the booked time slot to be eligible for a full refund
- **Listing Admin override:** Listing Account Admins may extend this window (e.g., 48 or 72 hours) per facility — they cannot set a shorter window than the platform minimum
- **Fee handling on refund:** The OpnTurf 5% convenience fee is refunded to the Renter only when the cancellation is within the eligible window. Stripe processing fees are non-refundable per Stripe policy and should be disclosed at checkout
- **Refund execution:** Refunds are processed back to the Renter's original payment method via Stripe. The corresponding transfer reversal is issued to the Listing Account Admin's connected Stripe account
- **Outside the window:** Cancellation requests outside the refund window are logged but no refund is issued. The platform should surface this clearly before the Renter confirms a cancellation

---

## Flow 1 — Public Search & Booking (Pre-Login)

### 1.1 Search

The global search on the homepage functions like a flight search:

- **Inputs:** Activity/space category, date range, location (city/zip radius)
- **Output:** Results page listing matching available time slots, one card per space/slot
- Each result card shows: facility name, space name, blueprint/layout name, date, time slot, price (listing price only — fees shown at checkout)

### 1.2 Space Detail & Booking

From a result card, the Renter can view:

- Facility-level rules (e.g., no outside food or drink) — rendered from the facility's RTE content
- Space-specific rules and participant/occupancy limits
- Blueprint image with the specific space highlighted via its mapping shape overlay
- Full pricing breakdown: listing price + OpnTurf convenience fee + Stripe processing fee = total charged

The Renter can book from:
- **The results/detail view** — standard flow
- **The map/blueprint view** — space is highlighted on the blueprint; user clicks it and proceeds to checkout

### 1.3 Cart

The Renter may add a time slot to a cart and continue searching to book additional spaces before checking out. All items in cart must be for availability that has not been claimed by another session.

**Booking hold:** When a Renter begins checkout (reaches payment entry), a short-duration hold (e.g., 10 minutes) must be placed on the slot to prevent double-booking. If checkout is not completed within the hold window, the slot is released and the Renter is notified.

### 1.4 Checkout — Guest Path

At checkout, an unauthenticated Renter may:

1. Enter contact details (first name, last name, email, phone)
2. Pay via Stripe-hosted payment element (card, Apple Pay, Google Pay/Venmo where available via Stripe)
3. Agree to Terms & Conditions
4. Receive a confirmation email containing:
   - Booking summary (facility, space, date/time, total paid)
   - A tokenized "manage booking" link (see 1.5)
   - A downloadable `.ics` calendar file

Guests do **not** create an account. A prompt to register may be shown post-confirmation but is not required.

### 1.5 Guest Booking Management (Post-Checkout)

The confirmation email contains a unique, tokenized link that allows the Guest to:

- View their booking details
- Request a cancellation and refund (if within the eligible refund window)
- Download the `.ics` file again

The token should be single-use per action and time-limited (e.g., 72 hours to initiate cancellation from booking date, subject to the refund window). Guests cannot view past bookings, multiple bookings in one place, or modify a booking — only view and cancel.

---

## Flow 2 — Standard Account Registration

### 2.1 Registration Options

- Google Sign-In (OAuth)
- Apple ID (Sign in with Apple)
- Email/password: collects First Name, Last Name, Email Address, Password, Confirm Password

All paths require agreement to Terms & Conditions.

### 2.2 Email/Password Verification

- On registration, a confirmation email is sent with an account activation link
- The account is in a **pending** state until the link is clicked
- Google and Apple sign-ins are considered verified immediately via the OAuth provider
- A pending account cannot complete bookings or access the logged-in dashboard

### 2.3 Post-Activation

On first activation, the user is logged in and lands on their **Dashboard**, which shows upcoming bookings within the next 30 days.

---

## Flow 3 — Standard User Actions (Logged In)

### 3.1 Bookings

- View all bookings: past and future, sorted by date
- Each booking shows: facility, space, date/time, amount paid, status (confirmed / cancelled / pending cancellation)

### 3.2 Calendar Integration

- **Connected calendar (Google):** Bookings auto-sync to the user's connected Google Calendar
- **Apple Calendar / other:** User can download a `.ics` file per booking
- Calendar connection is configured under account settings; Google connection requests calendar write permission during OAuth

### 3.3 Cancellation

- For future bookings within the refund window: a "Request Cancellation" action is available
- The Renter sees the refund eligibility status (eligible / not eligible) before confirming
- On confirmation: Stripe refund is triggered; booking status updates to "Cancelled"; confirmation email sent to Renter; notification sent to Listing Account Admin
- Outside the window: cancellation can still be requested but is flagged as no-refund; Listing Account Admin is notified

### 3.4 Upgrade to Listing Account

A Standard User may initiate creating a Listing Account from within their account settings. See Flow 4.

---

## Flow 4 — Opening a Listing Account

### 4.1 Path A — Existing Standard User

From account settings, the user selects "Create Listing Account" and provides:

- **Listing Account Name** — typically a business name
- **Slug** — a short unique identifier used in embed URLs and public-facing organization pages (e.g., `opnturf.com/[slug]`). Must be URL-safe, lowercase, and checked for uniqueness in real time before submission

### 4.2 Path B — New Registration via "List with Us"

From the public "List with Us" page, the user registers using the same options as Standard Account registration (Google, Apple, or email/password) **plus** fields for Listing Account Name and Slug. This simultaneously creates a Standard Account and a Listing Account.

### 4.3 Calendar Defaults on Listing Account Creation

- **Google sign-in:** Calendar sync permission is requested by default for the associated Google account; syncs bookings made against this listing account to that calendar
- **Apple sign-in:** Same behavior using Apple Calendar
- **Email/password:** User is prompted to connect a calendar under Listing Account settings; no default calendar is assumed
- Calendar settings are inherited at the account level but can be **overridden per facility** (useful when one account manages multiple facilities that need separate calendars)

### 4.4 Multiple Listing Accounts

By default, a user may only belong to one Listing Account. Super Admins may grant access to additional accounts. Users with access to multiple Listing Accounts see an account switcher in the navigation to toggle the active account context.

---

## Flow 5 — Listing Account: Facility, Blueprint & Space Management

### 5.1 Facilities

- Default limit: 5 facilities per Listing Account (Super Admin can raise this)
- Each facility has:
  - Name, address, contact info
  - Facility rules and info (Rich Text Editor — must not break brand/style guidelines; heading styles, links, and basic formatting permitted; raw HTML injection not permitted)
  - A configurable refund window (minimum = platform minimum of 24 hours; can be extended)
  - One or more Blueprints

### 5.2 Blueprints / Layouts

- Default limit: 3 blueprints per facility (Super Admin can raise this)
- Each blueprint has:
  - A name (e.g., "Main Floor", "Court A")
  - One uploaded image (the floor plan / layout image)
  - One or more Spaces

### 5.3 Spaces

Each space on a blueprint defines:

- **Role/type** — e.g., "Volleyball Court", "Soccer Field"
- **Listing price** — the amount the facility receives; fees are added on top at checkout
- **Occupancy limit** — max participants
- **Space-specific rules** — plain text or RTE
- **Mapping shape** — an editable polygon/shape overlay that highlights this space on the blueprint image. This shape is used in the public-facing booking UI and embed to show where the space is

Bulk mapping edit is available at the blueprint level to edit all space shapes on a blueprint simultaneously.

### 5.4 Embed Codes

At both the Facility and Blueprint level, the logged-in admin can retrieve an embed code snippet. See Flow 9 for URL patterns and behavior.

---

## Flow 6 — Listing Account: Publishing Availability

### 6.1 Releasing Time Slots

Listing Account Admins (and users with Add Availability permission) release availability as **fixed time slots** — discrete start/end time blocks (e.g., 9:00am–10:00am, 10:00am–11:00am).

When creating availability, the admin specifies:

- Facility
- Blueprint / Layout
- Space(s) — one or more spaces can be released in a single action
- Date and start/end time
- Recurrence — one-time or recurring on a schedule for up to 1 year from the current date
- Visibility — **Public** (appears in search and embed) or **Private** (hidden from public search; accessible only via direct slug URL or embed with the slug path)

### 6.2 Conflict Prevention

The system must prevent duplicate availability for the same space and overlapping time on the same date. On save, validate against existing availability and booked slots. Display a clear error if a conflict exists.

### 6.3 Editing & Deleting Availability

- **Unreleased / future unbooked slots:** Can be edited or deleted freely
- **Booked slots:** Cannot be deleted; admin must request or process a cancellation first
- Editing a booked slot's time or space is not permitted; only visibility can be toggled

---

## Flow 7 — Listing Account: User Management

### 7.1 Inviting Users

Account Admin sends an invite by email address. The invited user receives an email with a link that:

1. If they have an existing Standard Account: prompts them to log in and accept the invite
2. If they are new: takes them through Standard Account registration (Flow 2), then automatically associates them with the Listing Account on completion

### 7.2 Roles & Permissions

Users added to a Listing Account can be assigned either:

- **Account Admin Role** — full access to all actions within the account
- **Custom Permissions** — granular access selected from the matrix below

**Permission matrix** (selecting a parent category grants all child permissions):

| Category | Permissions |
|---|---|
| Facility | Create, Edit, Delete |
| Layouts (Blueprints) | Create, Edit, Delete |
| Space Management | Create, Edit, Delete |
| Add Availability | Create, Edit, Delete *(default for newly invited users)* |

### 7.3 Impersonation

A Listing Account Admin may impersonate any user within their account to verify the user sees the correct permissions and UI state. Impersonation sessions are logged with the originating admin's identity. See Flow 10 for Super Admin impersonation.

---

## Flow 8 — Listing Account Settings

### 8.1 Stripe Connect

- The Listing Account must connect a Stripe account before any availability can be set as bookable/public
- On connection, the platform validates that the connected Stripe account is active, verified, and capable of receiving payouts (i.e., not restricted or fraudulent)
- If validation fails, availability publishing is blocked and the admin is shown a clear error explaining what Stripe validation step is missing
- **Overrideable notification email:** By default, booking notifications (new booking, cancellation) are sent to the email address used when the Listing Account was created. The admin may specify a different notification email address in settings

### 8.2 Calendar Integration

- Admin can connect a Google or Apple calendar to the Listing Account
- When connected, all confirmed bookings against this account's facilities are synced to the connected calendar
- Calendar settings are set at the account level but can be overridden per facility (e.g., Facility A → Calendar A, Facility B → Calendar B)

---

## Flow 9 — Embed Path

Listing Accounts can embed booking UIs on external websites using iframe-compatible URLs.

| Embed Type | URL Pattern | Behavior |
|---|---|---|
| Facility-level | `https://opnturf.com/embed/[slug]/[facility_id]` | Shows all blueprints for the facility; dropdown allows switching between blueprints |
| Blueprint-level | `https://opnturf.com/embed/[slug]/[facility_id]/[blueprint_id]` | Shows availability for the specific blueprint only |

**Access control:** Private availability slots are not shown in embed views unless the embed URL is accessed via the authenticated listing account session. Public embeds only surface public availability.

**Embed code:** Provided as a pre-formatted `<iframe>` snippet in the facility and blueprint management pages.

---

## Flow 10 — Super Admin Actions

### 10.1 Account Management

- View a paginated, searchable list of all Listing Accounts (search by name, slug, email, Stripe status)
- Impersonate any Listing Account Admin (and from there, impersonate a user within that account)
- Deactivate a Listing Account (suspends public listings and new bookings; existing bookings remain visible)
- Delete a Listing Account (hard delete; requires confirmation; existing transaction records are retained for audit purposes)
- Manually mark a Listing Account as verified (bypass Stripe validation flag if needed)

### 10.2 User Management

- View all registered users (Standard and Listing Account)
- Deactivate or delete individual users
- Reset email verification status

### 10.3 Audit Log

A robust, tamper-evident log is stored in the database for all significant actions. The log must:

- Record the **original actor** (the real user who performed the action, even during impersonation) separately from the **effective actor** (the identity being impersonated, if any)
- Be searchable and filterable by: user, date range, action type, listing account, facility, and transaction ID
- Cover at minimum:

| Action Category | Events Logged |
|---|---|
| Authentication | Login, logout, failed login, password reset, email verification |
| Impersonation | Start impersonation, end impersonation (both admin→user and super admin→admin) |
| Account lifecycle | Account creation, deactivation, deletion, verification |
| Facility management | Create, edit, delete facility / blueprint / space |
| Availability | Create, edit, delete, publish, unpublish time slot |
| Transactions | Booking created, payment captured, cancellation requested, refund issued, refund failed |
| Permissions | User invited, role assigned, permission changed, user removed |

Super Admins can export filtered log results to CSV.

---

## Flow 11 — Legal & Terms

A publicly hosted Terms of Service document must cover all actor roles and be accessible from all registration flows, checkout, and the site footer. It must address:

- **Standard Users:** Booking terms, cancellation and refund policy, calendar sync data usage
- **Listing Account Admins & Users:** Facility listing responsibilities, payout terms, liability limitations, minimum refund window obligations
- **Payment disclosures:** Clear explanation that OpnTurf charges a 5% convenience fee on top of the listed price, and that Stripe processing fees are also added and non-refundable
- **Data & privacy:** What data is collected, how it is used, and third-party services (Stripe, Google, Apple) involved

---

## Open Questions / Decisions Needed

The following items are noted as undecided and should be resolved before development begins:

| # | Question | Impact |
|---|---|---|
| 1 | Should Listing Account Admins be able to manually create a booking on behalf of a Renter (e.g., phone-in reservation)? | Availability model, admin UI |
| 2 | Is there a waitlist mechanism if a desired slot is fully booked or just released? | Availability model |
| 3 | Can a single time slot support multiple simultaneous bookings (e.g., a large field rented to two groups at once)? Currently assumed 1 booking per slot per space | Availability/conflict model |
| 4 | What is the minimum notice required for a Listing Admin to cancel a confirmed booking (and what does the Renter receive)? | Refund logic, notifications |
| 5 | Should the platform send booking reminder notifications (e.g., 24hrs before)? Via email? SMS? | Notification system |
| 6 | Can a Standard User leave a review or rating for a facility after a booking? | Post-booking flow |
