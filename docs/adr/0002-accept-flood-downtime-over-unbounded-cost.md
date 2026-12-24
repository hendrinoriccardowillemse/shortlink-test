# Accept downtime under a flood instead of paying for flood protection

Threat T7 in the spec's threat model: a distributed flood of requests from many addresses can fill production's 2 replicas, so **Short links** slow down or time out for **Visitors**. We accept this. Front Door, a WAF or DDoS Protection would absorb a flood, but each has a fixed monthly fee the R100 budget can't carry, and removing the replica cap would let a flood grow the bill without limit. We'd rather have a predictable bill than stay up under attack. The in-app rate limit and the replica cap stay in place, so a flood costs availability, not money, and no data is exposed.

Revisit if people other than the **Owner** come to depend on the Short links, if the budget grows enough for a fixed-fee edge service, or if floods actually happen.
