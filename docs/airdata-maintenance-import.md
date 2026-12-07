# Import an AirData maintenance report

Use AirData Pro. No Enterprise account or API key is required.

1. Open AirData, then My Logs, Reports, New Report, and Maintenance Report.
2. Choose the date range, set the date format to YYYY-MM-DD, and leave upcoming items out. Finalize the report and choose View/Open.
3. Copy the table with the headings, or download the report CSV if your browser supports it.
4. In CRM, open Settings, Fleet, Maintenance, Quarterly. Paste the table into Import AirData maintenance report and click Preview maintenance import.
5. Check the serial match and service date before saving. Only ready rows are saved. Existing records are never overwritten. If a serial does not match, check the equipment label against both systems and update the fleet inventory only after confirming it. Then preview again.

The CRM stores the completion date, service name, reported operator and notes when present. It does not imply an inspection passed, infer future due dates, or import the service-period airtime or flight count as aircraft flight hours. Battery services stay with the battery. A current battery assignment is not evidence that the battery was installed on that aircraft at the time. Aircraft entries appear in the per-aircraft maintenance history and its existing print record. They do not close existing CRM issues or remove any next-due date or flight-hour threshold. Reconcile those separately in the aircraft maintenance form.

The source report does not expose a stable service ID. To guard against replay, the importer uses the equipment kind, normalized serial, service name and completion day. Same key with conflicting details in one report needs review. A second paste does not amend a first import. If a manual entry already exists for the same item and date, compare records before importing.

## Release

Apply the additive AirData privacy migration before enabling the UI. The new column defaults to false for existing records. The restrictive select policy makes flagged imports readable only by admins without changing access to legacy rows. Use a test account and synthetic records off production for the save and replay checks. For rollback, leave the database column and privacy policy in place. If any imported (`airdata_imported`) row exists, do not revert the app alone: an app-only revert lets imported rows supersede manual entries again, so open issues and next-due dates disappear from the quarterly view and print. Ship a forward fix, or export those rows to a backup and remove them first, then revert. Never drop the privacy policy while imported rows exist. If no imported row exists, reverting the application commit is enough.
