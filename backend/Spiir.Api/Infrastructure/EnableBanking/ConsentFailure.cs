using System.Net;

namespace Spiir.Api.Infrastructure.EnableBanking;

/// <summary>
/// Tells a lapsed bank consent apart from any other reason a call to Enable Banking failed.
/// </summary>
/// <remarks>
/// Shared by every caller that reads account data, so sync and an explicit balance refresh reach
/// the same verdict about the same exception. The distinction matters because the two cases need
/// opposite responses from the user: a lapsed consent is only fixed by reconnecting the bank,
/// whereas a timeout or a bank-side outage is fixed by waiting and retrying — telling someone to
/// reconnect when the bank was merely briefly down costs them their transaction history, since
/// full history is generally served only shortly after consent is granted.
/// </remarks>
public static class ConsentFailure
{
    /// <summary>
    /// Whether the exception is the bank refusing access rather than failing to serve it.
    /// </summary>
    /// <remarks>
    /// 401 and 403 only. A 400 is deliberately not treated as a lapse: Enable Banking also uses
    /// it for malformed requests, and reading our own bug as "your consent expired" would send
    /// the user off to reconnect a connection that was never broken. 404 is excluded for the same
    /// reason — it points at a wrong account uid, not at access.
    /// </remarks>
    public static bool IsConsentRejection(Exception ex) =>
        ex is HttpRequestException { StatusCode: HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden };

    /// <summary>
    /// What to tell the user, naming the fix rather than the status code.
    /// </summary>
    public static string Describe(Exception ex) =>
        IsConsentRejection(ex)
            ? "The bank refused access — the consent for this account has expired or been revoked. Reconnect the account to restore it."
            : $"The bank could not be reached: {ex.Message}";
}
