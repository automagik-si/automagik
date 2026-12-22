# Upgrading from Pocket

This change ends support for the Android app and Pocket Link. New builds omit the APK,
phone update feed, pairing commands, desktop Link service installer, and Bots phone socket.
Existing phones lose access to that Bots bridge when the host upgrades. Existing releases
and their assets remain available as historical records.

**Before updating am**, decide whether to stop an existing Link service. If you installed
it with am, use the previously installed trusted version's `am pocket link off` and check
`am pocket link status` while those commands are available. For an older Herdr mod,
disable it in the installation that owns it. Keep any data you need.

An upgrade does not disable or uninstall an existing service. It can remain running under
its previous configuration. The new CLI cannot pair devices, revoke old pairings or manage
that service. The upgrade leaves earlier installations, pairing records and credentials
alone. It does not remove shared chat history, account data or meter data.

The Android and Link plans in RFCs 0033, 0036, 0040 and 0046 and the phone-specific parts
of the release, CLI and live chat RFCs describe earlier versions. Desktop live chat continues
to use the projection in Bots. Memory providers can omit the former phone adapter.
