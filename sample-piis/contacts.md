# Contact sheet (synthetic test data — not real people)

Customer email: john.smith@example.com, phone: +1 (415) 555-0132
Full name: John Smith
Date of birth: 1979-02-28
SSN: 123-45-6789

| Name | Email | Phone |
|------|-------|-------|
| Emma Brown | emma.brown@example.net | +44 20 7946 0958 |
| Liam Wilson | liam.wilson@example.net | +44 20 7946 0123 |

```yaml
recipient:
  name: Sofia Rossi
  address1: Via Roma 22
  postalCode: "00184"
```

Log line from the order service:

```
2026-11-20 10:15:02 INFO payload={"sender":{"name":"Lucas Martin","address1":"12 Rue de Rivoli"},"status":"OK"}
```
