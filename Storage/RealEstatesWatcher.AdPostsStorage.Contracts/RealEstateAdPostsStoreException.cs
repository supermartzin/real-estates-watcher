namespace RealEstatesWatcher.AdPostsStorage.Contracts;

public class RealEstateAdPostsStoreException : Exception
{
    public RealEstateAdPostsStoreException()
    {
    }

    public RealEstateAdPostsStoreException(string message) : base(message)
    {
    }

    public RealEstateAdPostsStoreException(string message, Exception innerException) : base(message, innerException)
    {
    }
}
