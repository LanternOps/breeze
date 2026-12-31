package providers

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"
)

// StreamObject implements ObjectStreamer with the request DownloadContext
// makes.
func (s *S3Provider) StreamObject(ctx context.Context, remotePath string, start func() io.Writer) error {
	if s.Bucket == "" || s.Region == "" {
		return errors.New("s3 bucket and region are required")
	}
	if remotePath == "" {
		return errors.New("remote path is required")
	}
	client, err := s.getClient()
	if err != nil {
		return err
	}
	resp, err := client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.Bucket),
		Key:    aws.String(s.physicalKey(remotePath)),
	})
	if err != nil {
		if _, ok := errors.AsType[*s3types.NoSuchKey](err); ok {
			return fmt.Errorf("%w: %s", ErrObjectNotFound, err)
		}
		return fmt.Errorf("failed to get s3 object: %w", err)
	}
	defer func() { _ = resp.Body.Close() }() // read-only
	if _, err := io.Copy(DownloadProgressWriter(ctx, start()), resp.Body); err != nil {
		return fmt.Errorf("failed to read s3 object: %w", err)
	}
	return nil
}
