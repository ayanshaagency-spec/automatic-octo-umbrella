# Ayansha Health Care — client walkthrough

This folder is part of the existing client-demo bundle. The GitHub Pages workflow publishes only static frontend assets; it does not publish the Node.js API, database, secrets, OTP provider, or payment provider.

## Demo entry point

Open the published GitHub Pages URL and use the Patient Experience, Doctor Workspace, and Admin Operations links from the hub.

## Safe demonstration rules

- Use only fictional/sample information.
- Do not enter real patient information, personal phone numbers, passwords, OTPs, payment details, or clinical records.
- The static Pages build is a visual navigation demo. Backend-dependent actions are not live on GitHub Pages.
- Use the separately deployed HTTPS API origin only after its health, database, CORS, authentication, and authorization checks have passed.
- Keep payment flows disabled or in provider test mode until signed webhooks and reconciliation are verified.

## Current release gates

The backend Docker build and automated test workflows must pass for the exact release commit. A static Pages deployment or a successful Docker build alone is not production readiness.
