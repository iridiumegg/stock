# ES2 Stock Room

Technicians tap an NFC chip, pick parts, set quantities and choose a job. Admins manage parts, jobs, people and history.

| Page | Who | Address |
|---|---|---|
| Technician app | Everyone, after tapping the chip | `https://iridiumegg.github.io/stock/` |
| Admin | Anyone added as an admin | `https://iridiumegg.github.io/stock/admin.html` |

GitHub Pages serves the screens. The data lives in Supabase, a hosted Postgres database.

## Setup

For this copy, the database (Supabase project `es2-stockroom`), sample data and `config.js` are already done. Start at step 2. The other steps are here for rebuilding it.

### 1. Create the database

1. Create a project at supabase.com and save the database password somewhere safe.
2. Open **SQL Editor > New query**, paste all of `supabase/setup.sql`, and press **Run**.
3. Run `supabase/sample-data.sql` the same way if you want sample parts to try.

### 2. Create the admins

Do this once for each person.

1. Go to **Authentication > Users > Add user**. Enter the admin's email and a long password, and tick auto-confirm.
2. Open `supabase/add-admin.sql`, change the email and name, and run it in the SQL Editor.
3. Under **Authentication > Sign In / Providers**, turn off new user signups. Technicians do not need an account.

### 3. Connect the app

1. In Supabase, copy the project URL and the **publishable** key (older projects call it `anon`).
2. Paste both into `config.js`. They are meant to be public. **Never** put the secret or `service_role` key there.

### 4. Publish on GitHub Pages

1. Put these files at the top level of a GitHub repository. On GitHub's free plan the repository must be public.
2. Go to **Settings > Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`.
3. In Supabase, go to **Authentication > URL Configuration**. Set the Site URL to your `admin.html` address and add it to the redirect list. Password reset emails need this, plus the email setup under Good to know.

### 5. Set up the room

1. Sign in at `admin.html`. Under **Technicians**, add each person with a PIN. Under **Jobs**, add open job numbers.
2. Under **Setup**, copy the chip address. Write it to an NDEF chip (NTAG213 or larger) as a **URL** record, using any NFC writing app. On Android Chrome, the **Write to chip** button does it for you.
3. Tap the chip with a phone and check out a sample part.
4. Lock the chip with your NFC app only when you are sure. A locked chip cannot be rewritten, so a new room address means a new chip.

iPhone XS and newer read the chip with no app. Android needs NFC turned on. On metal shelving, use an on-metal chip.

## Good to know

- **Free plan pausing:** Supabase pauses free projects after about a week of low activity. You restore it from the Supabase dashboard. The paid plan does not pause.
- **Backups:** the free plan has no daily backups. Use **Export CSV** on Inventory and History regularly.
- **Stock and job material:** everything on the shelf is general stock or held for a job. Admins choose which under **Update > Received material**, and use **Move** to shift it between the two. At close-out, **Jobs > Material > Move all to stock** clears what is left. Technicians can take from either; the history shows whose material it was.
- **Deliveries:** **Inventory > Receive stock** takes a whole packing slip at once, for general stock or held for a job. Each line says whether the part is already on the list. Anything without a part number is an **Other** item: describe it and the app numbers it (OTHER-0001). Use **Edit** later to give it a real number or type. A delivery entered wrong can be undone in **History**.
- **Material ordered for a job:** **Jobs > Material > Add material**. It does not need to be in Inventory first, and stays out of that list (find it under **Ordered for jobs**). Choose **To the job** or **To the stock room**, where it is held for that job. **Remove** takes off a wrong entry.
- **Moving material:** **Move**, on a part in Inventory or in a job's material list, goes any direction: stock to job, job to stock, job to job. If material comes back from a job the app never recorded it on, use **Update > Received material** and choose where it is going.
- **Service and warranty:** **Jobs > Add service or warranty** takes a service number or title and a notes line. **Move > To > Other** does the same on the spot.
- **Returns** go back to the stock or job the parts came from.
- **Stock cannot go below zero.** If the shelf has more than the app says, use **Update > Counted the shelf**.
- **Returns are capped** at what that job took out. Leftovers from before the app go in through **Update > Received material**.
- **History is permanent.** Undo adds a second entry; it never erases the first. Parts, jobs and people with history are hidden or turned off instead of deleted. Clearing sample data is the one exception.
- **PINs:** five wrong tries lock a name for 15 minutes, and longer each time after. Resetting the PIN unlocks it and signs that person out of every phone.
- **Phones stay signed in for up to 90 days.** iPhones may clear this sooner if the app is not used for a week. The person taps the chip and enters the PIN again.
- **Password resets:** Supabase only emails members of your Supabase organization until you add your own mail server (Authentication > Emails > SMTP Settings). Without that, a forgotten admin password means deleting the user, adding them again and rerunning `add-admin.sql`. No stock data is lost.
- **To add an admin,** add the person under Authentication, then run `add-admin.sql`. To remove one, delete their user. Their name stays in the history.

## CSV import

Parts need the columns `Stock #` and `Part`. Optional: `Category`, `Bin`, `In stock`, `Unit`, `Low at`. Jobs need `Job #` and `Name`. If any row has a problem, nothing is imported and the message names the row.

## Files

| File | What it does |
|---|---|
| `index.html`, `js/tech.js` | Technician app |
| `admin.html`, `js/admin.js` | Admin |
| `js/common.js`, `style.css` | Shared code and ES2 brand styles |
| `js/supabase.js` | Supabase client library, version 2.121.0 |
| `supabase/setup.sql` | Tables, rules and permissions. Safe to run again |

There is no build step. Edit a file, push, and the site updates.
