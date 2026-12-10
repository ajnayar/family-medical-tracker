# Family Medical Tracker — Setup & Deployment Guide

Everything stays 100% inside your **Google Drive** (Google Sheets + Drive folder for scanned PDFs) and your **GitHub Pages** repo, with free phone push notifications via **ntfy.sh**.

---

## 1. Upgrade Your Existing Google Sheet & Apps Script Backend

1. Open your existing Google Sheet (**Family Medical Tracker - Backend**).
2. Click **Extensions → Apps Script**.
3. Replace the existing code in `Code.gs` with the full contents of [`apps-script/Code.gs`](./apps-script/Code.gs) and save (**Ctrl+S / Cmd+S**).
4. In the top toolbar, select **`setupFamilyHealth`** from the function dropdown and click **Run**.
   - Approve the Google permissions prompt if asked (this allows *your own* script to manage *your own* Sheet, Drive folder, daily trigger, and `ntfy.sh` requests).
5. Check the **Execution Log** at the bottom:
   - Copy the generated **Private ntfy.sh Topic** (e.g. `family-health-a1b2c3d4...`) — you'll use this in Step 4.
   - `setupFamilyHealth()` safely upgrades your existing sheet **without overwriting your real PINs or deleting existing rows**:
     - Fixes the duplicate `UserID = "B"` bug in `Profiles` (`Basavaraj → B1`, `Binoy → B2`)
     - Maps legacy roles (`Parent → Elder`, `User → Viewer`, `Aju & Meg → Admin`, `Binoy & Priya → Family`)
     - Appends the new columns (`Email`, `NtfyTopic`, `Active`, `CloudProvider`, `CloudFolder`, `DriveFolderUrl`, `Visit Type`, `Specialty`, `FollowUp Date`, `Inventory`, `Inventory As Of`, `Last Verified Date`, etc.) and backfills your existing rows in `Medical Records` & `Medicines`
     - Adds the `Checkin Logs`, **`Insurance`**, and **`Visit Reviews`** tabs, creates the **`Family Health Scans`** Drive folder, generates the HMAC session signing secret, and schedules the daily 8:00 AM trigger (`runDailyNotifications`)

---

## 2. Configure Your Family Profiles & PINs

Open the **`Profiles`** tab in your Google Sheet and update each row:

| Column | What to Enter |
|---|---|
| `UserID` | Short unique ID (e.g. `A`, `M`, `P`, `B2`, `J`, `L`, `B1`, `R`, `Z`) |
| `Name` | Display name shown on the login grid |
| `Role` | One of: **`Admin`**, **`Family`**, **`Elder`**, **`Viewer`** |
| `Pin` | Leave as `RESET` so the user picks their own 4–8 digit PIN on first sign-in (saved as a salted SHA-256 hash — never exposed to the browser or readable in plain text!) |
| `Email` | *(Optional)* User's Google email (their personal Drive scans/backup folder is shared with this email by default; editable in Settings ⚙️) |
| `NtfyTopic` | *(Optional)* Leave blank to use the shared family topic, or enter a personal topic |
| `Active` | `TRUE` (set to `FALSE` to immediately disable access) |

### Role Permissions Summary
- **`Admin`** (**Aju & Meg**): View, add, edit, refill, verify, and delete across all 9 profiles; can sign directly into any profile using their own Admin PIN; can **Reset PIN** for any family member from **Settings ⚙️**; and can run manual alert checks.
- **`Family`** (**Priya & Binoy**): View, add, edit, refill, verify, and delete all **`Elder`** profiles + their own profile. Other adults' personal records remain private.
- **`Elder`** (**Jyothi, Leela, Basavaraj, Renuka**): Prominent 2×2 large buttons on login; simplified large-text view of only their own profile; can view, add/edit visits, medicines & insurance, confirm weekly counts, and log refills — **cannot delete** records.
- **`Viewer`** (**Zoya**): Can **view** all 9 family profiles, AND has full **add / edit / delete** access on **her own (`Z`) profile** — including a dedicated **⭐ Ratings** section to rate her hospital/doctor experiences (what she liked/disliked, preferred doctor or nurse, 1–5 stars, and a Doctor & Hospital **Points Leaderboard**).

### Medical Insurance & Automatic Spouse / Family Sync
- Every profile has a **🛡️ Insurance** tab storing hospital-counter details: Insurance Agency, Plan Name, Policy Number (1-tap copy), Member ID / UHID (1-tap copy), TPA Name, Group/Employer, Official Legal Name, Sum Insured, Valid From & Renewal Date (with automatic 7-day & 1-day renewal push reminders), tappable 24×7 Helpline, Agent details, Claim Email, Co-Pay/Room-Rent notes, and Insurance E-Card / Policy PDF scans.
- Entering a spouse or covered family member's name (or tapping their family chip) automatically populates that shared policy into their profile too — recognizing both display names and official legal names (`A. Jyotheendar Nayar` / `A. J. Nayar` → Jyothi, `Priyadarshini J Nayar` → Priya, `AJ Nayar` → Aju).

---

## 3. Deploy the Apps Script Web App

1. In Apps Script, click **Deploy → New deployment**.
2. Click the gear icon next to *Select type* and choose **Web app**.
3. Set:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone` *(required so the static GitHub Pages frontend can call the endpoint; all medical data is still protected by your server-side PIN + HMAC token)*
4. Click **Deploy** and copy the **Web App URL** (`https://script.google.com/macros/s/.../exec`).
5. Paste that URL into `const API_URL = "..."` near the top of [`index.html`](./index.html), commit, and push to GitHub Pages.

> **Tip:** Whenever you update `Code.gs` later, choose **Deploy → Manage deployments → Edit (pencil) → New version → Deploy** so the URL stays the same.

---

## 4. Enable Free Push Notifications (`ntfy.sh`) on Phones

1. On each family member's phone (iPhone or Android), install the free **ntfy** app from the App Store / Play Store.
2. Open **ntfy**, tap **`+`** (Subscribe to topic), and paste the exact **Private ntfy.sh Topic** from Step 1 (also viewable anytime inside **Settings ⚙️** when signed in as Admin or Family).
3. To test immediately: in Apps Script, select **`sendTestNotification`** and click **Run** — every subscribed phone should buzz right away!

### What Notifications Are Sent Automatically (Daily at 8:00 AM)
- **Urgent Refill Alert (`<= 3` days left, configurable per medicine):** Pushes at 3, 2, 1, and 0 days remaining.
- **Buy-Soon Notice (`4–7` days left, at the 7-day mark):** Reminds the family to plan a refill instead of asking the weekly count question.
- **Weekly Pill-Count Check (`> 7` days left & `>= 7` days since last check):** Asks whether the expected remaining quantity matches what's in hand; entering a higher actual count automatically logs likely missed doses.
- **Doctor Follow-Up Reminder:** Pushes **1 day before** any scheduled follow-up date.
- **Insurance Renewal Reminder:** Pushes **7 days** and **1 day before** a policy's renewal date.

### Optional Script Properties (`Project Settings → Script Properties`)
- `APP_URL`: Your GitHub Pages URL (tapping an `ntfy` push notification opens the app directly!).
- `ENABLE_EMAIL_BACKUP`: Set to `true` to also send a daily email digest to `Admin` / `Family` profiles that have an `Email` filled in.
- `SHARE_SCANS_WITH_LINK`: Defaults to `true` so family members can open PDF scans on their phones without signing into your Google account; set to `false` if you want scans restricted strictly to Drive-shared Google accounts.

---

## 5. Install on Family Phones ("Add to Home Screen")

- **iPhone (Safari):** Open your GitHub Pages URL → tap **Share** → **Add to Home Screen**.
- **Android (Chrome):** Open your GitHub Pages URL → tap **⋮ Menu** → **Add to Home screen / Install app**.
- Once signed in with their PIN, each phone stays signed in for **30 days** until **Switch User** is tapped. If a phone is ever lost, run **`revokeAllSessions`** in Apps Script to sign out all devices immediately.
