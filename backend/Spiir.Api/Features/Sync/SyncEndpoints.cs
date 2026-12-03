using Spiir.Api.Data.Repositories;
using Spiir.Api.Domain.Entities;
using Spiir.Api.Features.Categorization;
using Spiir.Api.Infrastructure.EnableBanking;
using Spiir.Api.Services;

namespace Spiir.Api.Features.Sync;

public static class SyncEndpoints
{
    // PSD2 RTS on strong customer authentication caps AISP polling at ~4 calls/day per account
    // without customer interaction. We enforce a minimum gap between syncs to stay under that.
    private static readonly TimeSpan MinSyncGap = TimeSpan.FromHours(5);

    // Reading a balance is a second AISP access, charged against the same daily cap as the
    // transaction fetch beside it, so it deliberately runs on a slower clock than the sync: at
    // this gap a sync costs two accesses twice a day and one access the rest of the time, instead
    // of doubling every sync's cost. A balance that is a few hours stale is still worth far more
    // than the running transaction sum it replaces, and the account page can always ask for a
    // fresh one — that request comes from the account holder, so the unattended cap doesn't bind.
    private static readonly TimeSpan MinBalanceGap = TimeSpan.FromHours(12);

    public static IEndpointRouteBuilder MapSyncEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/sync").WithTags("Sync").RequireAuthorization();
        group.MapPost("/", SyncAll);
        return app;
    }

    private static async Task<IResult> SyncAll(
        BankAccountRepository bankAccounts,
        TransactionRepository transactions,
        RequisitionRepository requisitions,
        IEnableBankingClient eb,
        ICategorizationEngine categorizer,
        ICurrentUser currentUser,
        ILoggerFactory loggerFactory,
        bool fullHistory = false,
        CancellationToken ct = default)
    {
        var userId = currentUser.GetRequiredUserId();
        var accounts = await bankAccounts.GetAllForUserAsync(userId, ct);
        if (accounts.Count == 0)
            return TypedResults.Ok(new { message = "No bank accounts to sync.", synced = 0, skipped = 0, newTransactions = 0 });

        var logger = loggerFactory.CreateLogger("Sync");
        var now = DateTime.UtcNow;
        int synced = 0, skipped = 0, totalNew = 0, balancesUpdated = 0;

        // Failures used to be logged and then dropped, so a sync where every account was refused
        // returned the same "Synced 0 account(s), added 0 transaction(s)" as a sync that simply
        // found nothing new. Collecting them is what makes a broken connection visible without
        // reading the server log.
        var failures = new List<object>();
        var consentLapsed = 0;

        foreach (var account in accounts)
        {
            // The RTS cap applies to *unattended* polling; a full-history fetch is an explicit
            // user action, so the gap doesn't apply and would otherwise just block it.
            if (!fullHistory && account.LastSyncedAt.HasValue && now - account.LastSyncedAt.Value < MinSyncGap)
            {
                logger.LogInformation("Skipping account {Id} (synced {Ago:0}m ago)", account.Id,
                    (now - account.LastSyncedAt.Value).TotalMinutes);
                skipped++;
                continue;
            }

            try
            {
                // First sync asks for the longest history the bank will give rather than a fixed
                // window — a hardcoded 90 days silently truncated everything older, and banks
                // typically only expose full history for a short period after consent is granted,
                // so a too-small first request loses data that can't be re-fetched later.
                // Subsequent syncs just need what's happened since, with a day of overlap for
                // transactions that settled late (dedup on ExternalTransactionId handles the rest).
                // fullHistory forces the same path for an already-synced account, since accounts
                // synced under the old fixed-window behaviour are missing everything before it.
                var wantLongest = fullHistory || !account.LastSyncedAt.HasValue;
                DateOnly? dateFrom = wantLongest
                    ? null
                    : DateOnly.FromDateTime(account.LastSyncedAt!.Value.AddDays(-1));

                var ebTransactions = await eb.GetTransactionsAsync(
                    account.ExternalAccountId, dateFrom, longestHistory: wantLongest, ct);
                logger.LogInformation("Fetched {Count} transactions for account {Id}", ebTransactions.Count, account.Id);

                // Load existing IDs to avoid duplicates
                var existingIds = await transactions.GetExistingExternalIdsAsync(userId, account.Id, ct);

                var newTx = ebTransactions
                    .Where(t => !existingIds.Contains(t.TransactionId))
                    .ToList();

                // Categorize the whole batch up front — one pass over the rules per distinct
                // merchant, and at most a handful of Claude calls, instead of per transaction.
                var categoryByDescription = await categorizer.CategorizeManyAsync(
                    newTx.Select(t => t.Description).ToList(), userId, ct);

                foreach (var t in newTx)
                {
                    await transactions.InsertAsync(new Transaction
                    {
                        Id = Guid.NewGuid(),
                        UserId = userId,
                        BankAccountId = account.Id,
                        ExternalTransactionId = t.TransactionId,
                        BookingDate = t.BookingDate,
                        Amount = t.Amount,
                        Currency = t.Currency,
                        Description = t.Description,
                        CategoryId = categoryByDescription.TryGetValue(t.Description, out var categoryId) ? categoryId : null,
                        IsCategoryManual = false,
                        CreatedAt = now,
                    }, ct);
                }

                await bankAccounts.UpdateLastSyncedAtAsync(userId, account.Id, now, ct);

                totalNew += newTx.Count;
                synced++;

                // Best-effort and in its own try: the transactions above are already committed, so
                // letting a balance failure escape would skip the LastSyncedAt write and make the
                // next sync re-fetch everything it just imported.
                if (!account.BalanceFetchedAt.HasValue || now - account.BalanceFetchedAt.Value >= MinBalanceGap)
                {
                    try
                    {
                        var balance = await eb.GetBalanceAsync(account.ExternalAccountId, ct);
                        if (balance is not null)
                        {
                            await bankAccounts.UpdateBalanceAsync(
                                userId, account.Id, balance.Amount, balance.Currency,
                                balance.BalanceType, balance.ReferenceDate, now, ct);
                            balancesUpdated++;
                        }
                    }
                    catch (Exception ex)
                    {
                        // The last balance we stored stays as it is, with its own timestamp saying
                        // how old it is. Overwriting it with nothing would turn a stale figure into
                        // no figure, which is worse.
                        logger.LogWarning(ex, "Failed to read balance for account {Id}", account.Id);
                    }
                }
            }
            catch (Exception ex)
            {
                logger.LogError(ex, "Failed to sync account {Id}", account.Id);

                var rejected = ConsentFailure.IsConsentRejection(ex);
                if (rejected)
                {
                    consentLapsed++;
                    // Record it against the connection, so the accounts page can say so before
                    // the next sync is attempted. Only a Linked connection moves to Expired, so
                    // re-running a failing sync doesn't churn the row.
                    if (account.RequisitionId is { } requisitionId)
                        await requisitions.MarkExpiredAsync(userId, requisitionId, now, ct);
                }

                failures.Add(new
                {
                    accountId = account.Id,
                    account.Name,
                    reason = ConsentFailure.Describe(ex),
                    consentExpired = rejected,
                });
            }
        }

        // Run after every sync, not once: the settled twin of a planned payment can arrive in any
        // later sync, and only then does the planned copy become identifiable as superseded.
        var excludedPlanned = await transactions.ExcludeSupersededPlannedCopiesAsync(userId, ct);
        if (excludedPlanned > 0)
            logger.LogInformation("Excluded {Count} planned entries superseded by their settled copy.", excludedPlanned);

        // Every zero result has to name its own reason. There are three of them — nothing was
        // asked, nothing was returned, or the bank refused — and reporting the count alone made
        // them one sentence: "Synced 0 account(s), added 0 transaction(s)" read identically
        // whether every account was inside the minimum gap or every bank had refused. Surfacing
        // the failures (above) only fixed half of that; the skip needs saying too, because "too
        // soon to ask again" and "the connection is dead" demand opposite responses.
        string message;
        if (failures.Count == 0 && synced == 0 && skipped > 0)
        {
            message = $"Nothing to do — {skipped} account(s) were synced less than "
                      + $"{MinSyncGap.TotalHours:0} hours ago, so the bank was not asked again. "
                      + "\"Fetch full history\" ignores that gap.";
        }
        else if (failures.Count > 0 && synced == 0)
        {
            // A failure leads rather than trails: when nothing synced, the count is not the
            // headline, the reason is.
            message = $"Could not sync {failures.Count} account(s)."
                      + (consentLapsed > 0 ? $" {consentLapsed} need(s) reconnecting." : "");
        }
        else
        {
            message = $"Synced {synced} account(s), added {totalNew} transaction(s)."
                      + (skipped > 0 ? $" Skipped {skipped} synced recently." : "")
                      + (failures.Count > 0 ? $" {failures.Count} account(s) failed." : "")
                      + (consentLapsed > 0 ? $" {consentLapsed} need(s) reconnecting." : "")
                      + (excludedPlanned > 0 ? $" Excluded {excludedPlanned} planned payment(s) now settled." : "");
        }

        return TypedResults.Ok(new
        {
            synced,
            skipped,
            newTransactions = totalNew,
            balancesUpdated,
            excludedPlanned,
            failed = failures.Count,
            consentExpired = consentLapsed,
            failures,
            message,
        });
    }
}
