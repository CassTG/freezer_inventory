# Lab sample tracker

A small web app for tracking where every sample tube is in the lab's freezers and fridge, down to the position in a 9 × 9 box.

- **App:** static files (`index.html`, `styles.css`, `app.js`, `config.js`) hosted free on GitHub Pages.
- **Data:** a Supabase database (Postgres). Only signed-in people on the lab members list can read or change anything.
- **History:** every add, move, edit and take-out is written to an activity log by the database itself, and nobody can edit that log from the app.

Samples are de-identified. Use coded participant IDs only. Never put names or other identifying details in any field.

---

## One-time setup (about 20 minutes)

### 1. Create the database tables (Supabase)

1. Open `supabase/setup.sql` in a text editor. In section 7 near the bottom, replace `your.name@ubc.ca` with the email you will sign in with.
2. In Supabase, open your project, then **SQL Editor** → **New query**.
3. Paste in the whole file and click **Run**. You should see "Success. No rows returned".

The script is safe to run again: it skips anything that already exists.

4. Do the same with `supabase/update-2-reagents-and-cell-bank.sql` (nothing to edit). It adds reagents and antibodies, the cell bank and the cell dewar. 
5. Then do the same with `supabase/update-3-reagent-guidance.sql`, which adds dilutions, how-to-use notes and links for reagents. 
6. Then do the same with `supabase/update-4-fixed-locations.sql`, which adds the fixed list of reagent locations (managed under **Settings → Reagent locations**). **If your tracker is already running, only run the update scripts you haven't run yet.**

### 2. Lock down sign-ups

The app's address and key are public (that is how GitHub Pages works), so make sure strangers can't create accounts:

- **Authentication** → **Sign In / Providers** (or **Providers** → **Email**): turn **off** "Allow new users to sign up". Leave the Email provider itself **on**.

Even if this step were missed, the database rules only let in emails on the lab members list. The two settings back each other up.

### 3. Create everyone's login

For each lab member (including you):

1. **Authentication** → **Users** → **Add user** → **Create new user**.
2. Enter their email and a temporary password, and tick **Auto Confirm User**.
3. Add the same email to the members list. Your own email was added by the setup script. For everyone else, use the app's **Settings → Lab members** once you're signed in.

People can change their password under **Settings → Your password** after signing in.

### 4. Connect the app to the database

1. In Supabase, open **Project Settings** → **API** (or click **Connect** at the top of the project).
2. Copy the **Project URL** and the **anon public** key. Newer projects call it the **publishable** key; it starts with `sb_publishable_`.
3. Paste both into `config.js`:

   ```js
   supabaseUrl: "https://abcdefgh.supabase.co",
   supabaseAnonKey: "eyJ… or sb_publishable_…",
   ```

**Never** paste the `service_role` / secret key anywhere in these files.

### 5. Put the app on GitHub Pages

1. On GitHub, click **New repository**, name it e.g. `sample-tracker`, and create it. On a free GitHub account, Pages only works for **public** repositories. That's fine: the repository holds only the app's code, and no sample data.
2. Click **Add file** → **Upload files**. Drag in `index.html`, `styles.css`, `app.js`, `config.js` (and this README and the `supabase` folder if you like), then commit.
3. Go to **Settings** → **Pages**. Under "Build and deployment", set Source to **Deploy from a branch**, choose `main` and `/ (root)`, then click **Save**.
4. After a minute the address appears at the top of that page, e.g. `https://yourname.github.io/sample-tracker/`.

### 6. Tell Supabase the app's address

In Supabase, go to **Authentication** → **URL Configuration** and set **Site URL** to the GitHub Pages address from step 5. Password-reset links need this.

### 7. Check it

- Open the address and sign in. You should see four units: −80 °C freezer, −20 °C freezer, 4 °C fridge and cell dewar.
- Open **Settings** and correct each unit's layout (shelves, racks per shelf, rows per rack, boxes per row). The starting numbers are estimates.
- Open the address in a private/incognito window. You should only get the sign-in page.

---

## Everyday use

| To… | Do this |
|---|---|
| Add a box | Open a rack → click an empty **+** slot → fill in the box ID (write the same ID on the box) |
| Add samples | Open a box → click an empty position. Paste a list of IDs (one per line) or generate a numbered run. They fill empty spots left → right, then down. |
| Find a sample | Search box at the top (sample ID, participant code, box, project…). Click a result to jump to it. |
| Use / discard a sample | Click it → **Take out** → Used up / Discarded / Shipped / Missing. The position is freed but the record and history stay. |
| Move a sample | Click it → **Move** → click an empty position in any box |
| Move a box | Open the box → **Move box** → click an empty slot in any rack |
| Add a reagent or antibody | **Reagents** → **+ Add**. Write its ID on the container (R012, or AB012 for an antibody). One entry per bottle or lot. |
| Import a reagent list | **Reagents** → **Import from Excel**. You see a preview before anything is saved. |
| Use a reagent | Click it for where it is, how to use it, which lot to use first and matching secondaries. Antibodies have a dilution calculator. |
| Fill in gaps | **Reagents** → **Missing info** lists entries without a location, storage temperature or antibody details |
| Flag a reagent | Click it → Running low / Ordered / Finished |
| Record a freeze-down | **Cell bank** → **+ Add freeze-down**, then choose the box and number of vials |
| Thaw a vial | **Cell bank** → batch → vial → **Thawed** |
| Scan a QR code | Each unit has a short page for phones: `#/log/M80`, `#/log/M20`, `#/log/F4` and `#/log/DW` (the unit's code from Settings). `#/reagents` opens reagents. |
| See who did what | **Activity** |
| Back up | **Export** downloads an Excel file (Samples, Boxes, Reagents, Cell bank, Activity). Save one to the lab SharePoint monthly. |

Location codes read as unit, shelf, rack, row (D), place, position. For example, `M80-S1-R2-D3-B5-C7` is the −80, shelf 1, rack 2, row 3, box place 5, position C7. The dewar has no shelves, so its codes are shorter: `DW-R2-B3-A1` is the dewar, rack 2, box 3, position A1. Box 1 is at the top of each dewar rack.

## Good to know

- **Demo mode:** if `config.js` has no URL and key, the app runs with example data that stays in your browser. Handy for training.
- **Two people at once:** the database refuses to put two samples in the same position or two boxes in the same slot, so whoever saves second gets a message and the view refreshes. The app also refreshes itself every minute or so.
- **Free Supabase projects may pause** after a period with no use. If the app ever says it can't load, open the Supabase dashboard and restore the project.
- **Password reset emails** come from Supabase's built-in mail service, which is rate-limited. If one doesn't arrive, reset the password in **Authentication → Users** instead.
- **Data location:** where the data lives is the region you picked when you created the Supabase project. It's shown under Project Settings → General.
