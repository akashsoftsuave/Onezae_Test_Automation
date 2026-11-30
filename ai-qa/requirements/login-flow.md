# Application flow — OneZae Admin login

1. Open `<QA base URL>/login`.
2. On a developer-tunnel URL a one-time interstitial ("You are about to connect to a developer tunnel at …" with a **Continue** button) may precede the page; dismissing it is environment plumbing, not part of the product flow.
3. Enter **Email/Username\*** and **Password\***, press **Log In**.
4. Success → the admin dashboard (configured path) with authenticated navigation (for example Dashboard, Rides Operations, Customers, Reports, Settings). Failure → the user remains on `/login` with visible feedback.
5. Visiting a protected page while signed out is expected to lead back to `/login` (not part of the five proof-of-concept scenarios).
