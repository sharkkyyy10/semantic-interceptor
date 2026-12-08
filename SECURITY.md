# Security

Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on
https://github.com/sharkkyyy10/semantic-interceptor/security, not in public issues.

Include the affected package and version, a minimal reproduction and the impact you expect.
You should get a first answer within seven days.

The fetch adapter only merges requests that a rule allows, and never merges non-idempotent methods
unless a rule opts in with an operator declared idempotent. Reports that show a merge changing a
response a caller receives are treated as security issues.
