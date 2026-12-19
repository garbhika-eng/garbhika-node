# Garbhika local database setup
 
The booking and account lifecycle now require MongoDB transactions. Use MongoDB Atlas or a local replica set (a standalone server is not supported). Configure a connection string such as:

```env
MONGODB_URI=mongodb://127.0.0.1:27017/garbhika?replicaSet=rs0
```

For a new local instance, start MongoDB with `--replSet rs0` and initialize the replica set with `rs.initiate()`. Do not run initialization on an existing production cluster. Atlas requires no replica-set initialization. The API checks transaction capability at startup. Back up the database before deployment.

For S3 documents, the existing private bucket must grant the application `s3:ListBucketVersions` on the bucket and `s3:DeleteObject` / `s3:DeleteObjectVersion` on the private prefix. Account deletion queues a retryable object-erasure job; versioned data is removed for the exact object key. Configure IAM and lifecycle/retention in staging and verify the job finishes. If AWS Object Lock prevents deletion, a job will retry and needs operator review.

Refresh cookies are now separated by mother, expert and admin portal. Existing browser sessions must sign in again after both repositories are deployed.

## Temporary booking payment bypass and Brevo email

When either `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET` is absent, consultation checkout is skipped and no payment is collected. An available slot is confirmed after the customer reviews and confirms the summary; a preferred-time request stays pending until the expert accepts it. The booking is visible to the customer and expert. No demo accounts or bookings are created.

Configure Brevo in the backend `.env` and restart the API. The sender address must be verified in Brevo:

```env
BREVO_API_KEY=your_brevo_api_key
BREVO_SENDER_EMAIL=verified-sender@yourdomain.com
CLIENT_URL=http://localhost:5173
```

Email notifications cover account OTP and verification, password reset and changes, expert application decisions, booking status changes and reminders. Booking email contains the service, expert, appointment time, status and payment state.
