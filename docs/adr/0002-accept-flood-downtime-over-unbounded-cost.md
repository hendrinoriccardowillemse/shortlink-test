# Accept downtime under a flood instead of paying for flood protection

Threat T7 in the spec's threat model: a distributed flood of requests from many addresses can fill production's 1 replica, so **Short links** slow down or time out for **Visitors**. We accept this. Front Door, a WAF or DDoS Protection would absorb a flood, but each has a fixed monthly fee the R100 budget can't carry, and removing the replica cap would let a flood grow the bill without limit. We'd rather have a limited bill than stay up under attack. The in-app rate limit and the replica cap stay in place, so a flood costs mostly availability, and no data is exposed.

## Consequences

The cap limits the bill; it doesn't keep it under R100. Both environments share one free grant of 200 replica-hours a month, and steady traffic, even one bot, can keep a replica awake all month. At December 2026 prices, compute then costs about R246 for one replica and R587 for two. Requests beyond 2 million a month and logs beyond 5 GB cost extra. So production and staging are each capped at 1 replica, not the 2 the spec allows for production, and scale to zero after 60 idle seconds. The budget alert is how the Owner finds out.

Revisit if people other than the **Owner** come to depend on the Short links, if the budget grows enough for a fixed-fee edge service, or if floods actually happen.
