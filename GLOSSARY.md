# Shortlink

A personal link shortener: the **Owner** turns long URLs into short ones that anyone can follow, and sees how often each one is followed.

## Language

**Owner**:
The one person who may create, list and delete **Short links**. Everyone else can only follow them.
_Avoid_: Admin, user, creator, account

**Owner page**:
The signed-in page where the **Owner** creates, lists and deletes **Short links** and sees each one's **Click total**.
_Avoid_: Dashboard, admin panel, console

**Visitor**:
Anyone who follows a **Short link**. Visitors are anonymous and nothing about them is kept.
_Avoid_: User, clicker, guest

**Short link**:
A short, shareable URL that sends a **Visitor** to a **Destination**. It is made of the service's host plus a **Short code**.
_Avoid_: Link (on its own), alias, redirect, tiny URL

**Short code**:
The random 8-character letter-and-digit identifier that ends a **Short link** and picks out exactly one **Destination**. The system chooses it; the **Owner** cannot. A Short code is never given out twice, even after its **Short link** is deleted.
_Avoid_: Slug, alias, key, ID, token

**Destination**:
The long URL a **Short link** sends **Visitors** to. It is fixed when the **Short link** is created and never changes.
_Avoid_: Target, long link, original URL

**Click**:
One time a **Visitor**, person or bot, follows a **Short link** and is sent on to its **Destination**.
_Avoid_: Visit, hit, view

**Click total**:
The running count of **Clicks** on one **Short link**: a rough number, not analytics. Nothing about individual **Clicks** is recorded.
_Avoid_: Analytics, stats, views
