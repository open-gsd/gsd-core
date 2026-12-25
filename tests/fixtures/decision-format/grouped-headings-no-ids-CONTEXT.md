# Phase 4: Storage and API - Context

<decisions>
## Implementation Decisions

### Storage
- **Database:** Use PostgreSQL for the primary datastore
- **Cache:** Keep sessions in Redis with a one-day expiry

### API shape
- **Pagination:** Cursor based, never offset based
- **Errors:** Return problem-details JSON on every failure

</decisions>
