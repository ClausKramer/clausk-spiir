namespace Spiir.Api.Domain.Entities;

public class Requisition
{
    public Guid Id { get; set; }
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    public string Reference { get; set; } = "";
    public string AspspName { get; set; } = "";
    public string AspspCountry { get; set; } = "";
    public RequisitionStatus Status { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }

    /// <summary>
    /// The session Enable Banking returned when this connection was finalized. A session is what
    /// actually carries access to the accounts — an account uid on its own says nothing about
    /// whether it still works.
    /// </summary>
    public string? SessionId { get; set; }

    /// <summary>
    /// When access lapses, as reported at consent time. Null for connections made before this was
    /// recorded; a guessed date would be worse than an honest absence.
    /// </summary>
    public DateTime? ConsentExpiresAt { get; set; }
}

public enum RequisitionStatus
{
    Pending,
    Linked,
    Expired,
    Failed,
}
